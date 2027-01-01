use bytes::Bytes;
use serde::{Deserialize, Serialize};
use crate::digest::sha256_hex;

use crate::space::audit_logs::{create_audit_log, AuditDetails, AuditEvent, CreateAuditLogParams};
use crate::canvas::base::is_canvas_base_key;
use crate::canvas::snapshot::read_base_snapshot;
use crate::space::change_seq::{touch_document, DocumentWriteValues, RevWrite};
use crate::db::{create_id, IdType, Row, SpaceStore};
use crate::documents::store::readonly_error;
use crate::documents::stored_content::prepare_document_content;
use crate::{params, Error, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub id: String,
    pub document_id: String,
    pub rev: i64,
    pub slug: String,
    #[serde(skip)]
    pub snapshot: Vec<u8>,
    pub checksum: String,
    pub parent_rev: Option<i64>,
    pub message: Option<String>,
    pub created_at: i64,
    pub created_by: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionMetadata {
    pub id: String,
    pub document_id: String,
    pub rev: i64,
    pub slug: String,
    pub checksum: String,
    pub parent_rev: Option<i64>,
    pub message: Option<String>,
    pub created_at: i64,
    pub created_by: String,
}

impl RevisionMetadata {
    pub const COLUMNS: &'static str =
        "id, document_id, rev, slug, checksum, parent_rev, message, created_at, created_by";

    pub fn from_row(r: &Row) -> Result<RevisionMetadata> {
        Ok(RevisionMetadata {
            id: r.string(0)?,
            document_id: r.string(1)?,
            rev: r.i64(2)?,
            slug: r.string(3)?,
            checksum: r.string(4)?,
            parent_rev: r.opt_i64(5)?,
            message: r.opt_string(6)?,
            created_at: r.ts(7)?,
            created_by: r.string(8)?,
        })
    }
}

impl Revision {
    pub const COLUMNS: &'static str =
        "id, document_id, rev, slug, snapshot, checksum, parent_rev, message, created_at, created_by";

    pub fn from_row(r: &Row) -> Result<Revision> {
        Ok(Revision {
            id: r.string(0)?,
            document_id: r.string(1)?,
            rev: r.i64(2)?,
            slug: r.string(3)?,
            snapshot: r.opt_blob(4)?.unwrap_or_default(),
            checksum: r.string(5)?,
            parent_rev: r.opt_i64(6)?,
            message: r.opt_string(7)?,
            created_at: r.ts(8)?,
            created_by: r.string(9)?,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RevisionKind {
    Save,
    Checkpoint,
    Restore,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateRevisionOptions {
    pub message: Option<String>,
    pub parent_rev: Option<i64>,
    pub kind: Option<RevisionKind>,
    /// Snapshot of a live canvas, taken by the process that holds its working set.
    pub canvas_base_key: Option<String>,
}

fn coalesces_with_previous(kind: RevisionKind) -> bool {
    matches!(kind, RevisionKind::Save | RevisionKind::Checkpoint)
}

const LARGE_PAYLOAD_BYTES: usize = 512 * 1024;

fn compress_blocking(content: Vec<u8>) -> Result<Vec<u8>> {
    let mut params = brotli::enc::BrotliEncoderParams::default();
    params.quality = if content.len() > LARGE_PAYLOAD_BYTES { 4 } else { 11 };
    params.size_hint = content.len();
    params.lgwin = crate::digest::brotli_window(content.len());
    let mut out: Vec<u8> = Vec::new();
    brotli::BrotliCompress(&mut &content[..], &mut out, &params)?;
    Ok(out)
}

async fn compress_revision_content(content: &str) -> Result<Vec<u8>> {
    let bytes = content.as_bytes().to_vec();
    #[cfg(target_arch = "wasm32")]
    return compress_blocking(bytes);
    #[cfg(not(target_arch = "wasm32"))]
    tokio::task::spawn_blocking(move || compress_blocking(bytes))
        .await
        .map_err(|error| Error::Other(format!("compression task failed: {error}")))?
}

fn decompress_revision_content(compressed: &[u8]) -> Result<String> {
    let mut out: Vec<u8> = Vec::new();
    brotli::BrotliDecompress(&mut &compressed[..], &mut out)
        .map_err(|_| Error::Other("Failed to decompress revision content".to_owned()))?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}

const INLINE_SNAPSHOT_BYTES: usize = 1024 * 1024;

fn revision_snapshot_prefix(document_id: &str) -> String {
    format!("revisions/{document_id}/")
}

fn revision_snapshot_key(document_id: &str, revision_id: &str) -> String {
    format!("{}{revision_id}", revision_snapshot_prefix(document_id))
}

async fn store_snapshot(
    s: &SpaceStore,
    document_id: &str,
    revision_id: &str,
    compressed: Vec<u8>,
) -> Result<Vec<u8>> {
    if compressed.len() <= INLINE_SNAPSHOT_BYTES {
        return Ok(compressed);
    }
    s.blobs
        .put(&s.space_id, &revision_snapshot_key(document_id, revision_id), Bytes::from(compressed))
        .await?;
    Ok(Vec::new())
}

async fn discard_spilled_snapshot(
    s: &SpaceStore,
    document_id: &str,
    revision_id: &str,
    snapshot: &[u8],
) -> Result<()> {
    if snapshot.is_empty() {
        s.blobs.delete(&s.space_id, &revision_snapshot_key(document_id, revision_id)).await?;
    }
    Ok(())
}

async fn read_snapshot(s: &SpaceStore, id: &str, document_id: &str, snapshot: &[u8]) -> Result<Vec<u8>> {
    if !snapshot.is_empty() {
        return Ok(snapshot.to_vec());
    }
    match s.blobs.read(&s.space_id, &revision_snapshot_key(document_id, id)).await? {
        Some(stored) => Ok(stored.to_vec()),
        None => Err(Error::Other(format!("Snapshot of revision {id} is missing from storage"))),
    }
}

pub(crate) async fn delete_revision_snapshots(s: &SpaceStore, document_id: &str) -> Result<()> {
    crate::blob::delete_prefix(s.blobs.as_ref(), &s.space_id, &revision_snapshot_prefix(document_id))
        .await?;
    Ok(())
}

async fn get_document_slug(s: &SpaceStore, document_id: &str) -> Result<String> {
    s.db
        .query_opt("SELECT slug FROM document WHERE id = ?", params![document_id], |r| r.string(0))
        .await?
        .ok_or_else(|| Error::Other(format!("Document {document_id} not found")))
}

pub(crate) async fn get_latest_revision_created_at(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Option<i64>> {
    s.db
        .query_opt(
            "SELECT created_at FROM revision WHERE document_id = ? ORDER BY rev DESC LIMIT 1",
            params![document_id],
            |r| r.ts(0),
        )
        .await
}

const OVERWRITE_WINDOW_SECS: i64 = 3 * 60 * 60;

#[allow(clippy::too_many_arguments)]
async fn insert_revision(
    s: &SpaceStore,
    id: &str,
    document_id: &str,
    slug: &str,
    snapshot: &[u8],
    checksum: &str,
    parent_rev: Option<i64>,
    message: Option<&str>,
    created_at: i64,
    created_by: &str,
) -> Result<(i64, Option<i64>)> {
    let rows: Vec<(i64, Option<i64>)> = s
        .db
        .query_all(
            "INSERT INTO revision (id, document_id, rev, slug, snapshot, checksum, parent_rev, \
             message, created_at, created_by) VALUES (?, ?, \
             coalesce((SELECT max(rev) FROM revision WHERE document_id = ?), 0) + 1, \
             ?, ?, ?, coalesce(?, (SELECT max(rev) FROM revision WHERE document_id = ?)), ?, ?, ?) \
             RETURNING rev, parent_rev",
            params![
                id,
                document_id,
                document_id,
                slug,
                snapshot,
                checksum,
                parent_rev,
                document_id,
                message,
                created_at,
                created_by
            ],
            |r| Ok((r.i64(0)?, r.opt_i64(1)?)),
        )
        .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| Error::Other(format!("Failed to create revision for document {document_id}")))
}

struct RevisedDocument {
    document_type: Option<String>,
    canvas: bool,
    readonly: bool,
}

async fn revised_document(s: &SpaceStore, document_id: &str) -> Result<RevisedDocument> {
    s.db.query_opt(
        "SELECT type, content_key, readonly FROM document WHERE id = ?",
        params![document_id],
        |r| {
            Ok(RevisedDocument {
                document_type: r.opt_string(0)?,
                canvas: r.opt_string(1)?.is_some_and(|key| is_canvas_base_key(&key)),
                readonly: r.bool(2)?,
            })
        },
    )
    .await?
    .ok_or_else(|| Error::NotFound(format!("Document {document_id}")))
}

/// A canvas revision points at a base snapshotted by the server process,
/// which owns the live canvas; the core never snapshots one itself.
pub(crate) async fn create_revision(
    s: &SpaceStore,
    document_id: &str,
    document_content: &str,
    options: CreateRevisionOptions,
) -> Result<Revision> {
    let created_by = s.actor().creator()?.to_owned();
    let document = revised_document(s, document_id).await?;
    let canvas_key = match options.canvas_base_key.clone() {
        Some(key) if is_canvas_base_key(&key) => Some(key),
        Some(key) => return Err(Error::Other(format!("{key} is not a canvas base key"))),
        None if document.canvas => {
            return Err(Error::invalid(
                "A canvas revision needs a snapshot of the live canvas",
            ));
        }
        None => None,
    };
    let content: String = canvas_key.clone().unwrap_or_else(|| {
        prepare_document_content(s, document.document_type.as_deref(), document_content).into_owned()
    });
    let checksum = sha256_hex(&content);
    let kind = options.kind.unwrap_or(RevisionKind::Save);
    let parent_rev = options.parent_rev;
    let message: Option<String> = options.message.clone().filter(|m| !m.is_empty());

    let snapshot_of = |revision_id: String| {
        let canvas_key = canvas_key.clone();
        let content = content.clone();
        async move {
            match canvas_key {
                Some(key) => Ok::<Vec<u8>, Error>(key.into_bytes()),
                None => {
                    let compressed = compress_revision_content(&content).await?;
                    store_snapshot(s, document_id, &revision_id, compressed).await
                }
            }
        }
    };

    let sql = format!(
        "SELECT {} FROM revision WHERE document_id = ? ORDER BY rev DESC LIMIT 1",
        Revision::COLUMNS
    );
    let last_revision: Option<Revision> =
        s.db.query_opt(&sql, params![document_id], Revision::from_row).await?;

    if let Some(last) = &last_revision {
        if last.checksum == checksum && last.parent_rev == parent_rev {
            return Ok(last.clone());
        }
    }

    let last_is_recent = last_revision
        .as_ref()
        .map(|last| s.now_secs() - last.created_at < OVERWRITE_WINDOW_SECS)
        .unwrap_or(false);

    let published_rev: Option<i64> = s
        .db
        .query_opt(
            "SELECT published_rev FROM document WHERE id = ?",
            params![document_id],
            |r| r.opt_i64(0),
        )
        .await?
        .flatten();
    let last_is_published = last_revision
        .as_ref()
        .map(|last| Some(last.rev) == published_rev)
        .unwrap_or(false);

    if let Some(last) = &last_revision {
        if last_is_recent && !last_is_published && coalesces_with_previous(kind) {
            let updated_message: Option<String> =
                options.message.clone().or_else(|| last.message.clone());
            let id = create_id(IdType::Revision);
            let snapshot = snapshot_of(id.clone()).await?;

            let swap = {
                let (id, snapshot, checksum, updated_message) =
                    (id.clone(), snapshot.clone(), checksum.clone(), updated_message.clone());
                let document_id = document_id.to_owned();
                let last_rev = last.rev;
                s.tx(move |tx| async move {
                    let current: Option<(String, i64)> = tx
                        .db
                        .query_opt(
                            "SELECT id, length(snapshot) FROM revision WHERE document_id = ? AND rev = ?",
                            params![&document_id, last_rev],
                            |r| Ok((r.string(0)?, r.opt_i64(1)?.unwrap_or(0))),
                        )
                        .await?;
                    let Some(current) = current else {
                        return Err(Error::Other(format!(
                            "Revision {last_rev} of document {document_id} is gone"
                        )));
                    };
                    tx.db
                        .execute(
                            "UPDATE revision SET id = ?, snapshot = ?, checksum = ?, message = ? WHERE id = ?",
                            params![&id, snapshot.as_slice(), &checksum, updated_message, &current.0],
                        )
                        .await?;
                    Ok(current)
                })
                .await
            };
            let replaced = match swap {
                Ok(replaced) => replaced,
                Err(error) => {
                    discard_spilled_snapshot(s, document_id, &id, &snapshot).await?;
                    return Err(error);
                }
            };
            if replaced.1 == 0 {
                if let Err(error) =
                    s.blobs.delete(&s.space_id, &revision_snapshot_key(document_id, &replaced.0)).await
                {
                    eprintln!("warn: failed to delete replaced revision snapshot of {document_id}: {error}");
                }
            }

            let mut log = CreateAuditLogParams::new(document_id, AuditEvent::Save);
            log.space_id = Some(s.space_id.clone());
            log.revision_id = Some(last.rev);
            log.details = Some(AuditDetails::message(
                message.clone().unwrap_or_else(|| "Revision updated".to_owned()),
            ));
            create_audit_log(s, log).await?;

            let mut revision = last.clone();
            revision.id = id;
            revision.snapshot = snapshot;
            revision.checksum = checksum;
            revision.message = updated_message;
            return Ok(revision);
        }
    }

    let id = create_id(IdType::Revision);
    let now = s.now_secs();
    let slug = get_document_slug(s, document_id).await?;
    let snapshot = snapshot_of(id.clone()).await?;

    let id_ref = &id;
    let slug_ref = &slug;
    let snapshot_ref = &snapshot;
    let checksum_ref = &checksum;
    let message_ref = message.as_deref();
    let created_by_ref = &created_by;
    let inserted = s
        .tx(|tx| async move {
            crate::quota::check_revision_create(&tx).await?;
            insert_revision(
                &tx,
                id_ref,
                document_id,
                slug_ref,
                snapshot_ref,
                checksum_ref,
                parent_rev,
                message_ref,
                now,
                created_by_ref,
            )
            .await
        })
        .await;
    let (rev, created_parent_rev) = match inserted {
        Ok(created) => created,
        Err(error) => {
            discard_spilled_snapshot(s, document_id, &id, &snapshot).await?;
            return Err(error);
        }
    };

    touch_document(
        s,
        document_id,
        DocumentWriteValues { current_rev: Some(RevWrite::MaxWith(rev)), ..Default::default() },
        None,
        None,
    )
    .await?;

    let mut log = CreateAuditLogParams::new(document_id, AuditEvent::Save);
    log.space_id = Some(s.space_id.clone());
    log.revision_id = Some(rev);
    log.details = Some(AuditDetails {
        message: Some(message.clone().unwrap_or_else(|| "Revision created".to_owned())),
        parent_rev: Some(created_parent_rev),
        ..Default::default()
    });
    create_audit_log(s, log).await?;

    Ok(Revision {
        id,
        document_id: document_id.to_owned(),
        rev,
        slug,
        snapshot,
        checksum,
        parent_rev: created_parent_rev,
        message,
        created_at: now,
        created_by,
    })
}

pub(crate) async fn get_revision(s: &SpaceStore, document_id: &str, rev: i64) -> Result<Option<Revision>> {
    let sql = format!("SELECT {} FROM revision WHERE document_id = ? AND rev = ?", Revision::COLUMNS);
    s.db.query_opt(&sql, params![document_id, rev], Revision::from_row).await
}

pub(crate) async fn get_revision_content(
    s: &SpaceStore,
    document_id: &str,
    rev: i64,
) -> Result<Option<String>> {
    let Some(record) = get_revision(s, document_id, rev).await? else {
        return Ok(None);
    };
    let snapshot = read_snapshot(s, &record.id, &record.document_id, &record.snapshot).await?;
    let canvas_key = String::from_utf8_lossy(&snapshot).into_owned();
    if is_canvas_base_key(&canvas_key) {
        let value = read_base_snapshot(s, &canvas_key).await?;
        return Ok(Some(serde_json::to_string(&value)?));
    }
    match decompress_revision_content(&snapshot) {
        Ok(content) => Ok(Some(content)),
        Err(error) => {
            eprintln!("error: failed to decompress revision {rev} for document {document_id}: {error}");
            Ok(None)
        }
    }
}

pub(crate) async fn get_canvas_revision_base_key(
    s: &SpaceStore,
    document_id: &str,
    rev: i64,
) -> Result<Option<String>> {
    let Some(record) = get_revision(s, document_id, rev).await? else {
        return Ok(None);
    };
    let snapshot = read_snapshot(s, &record.id, &record.document_id, &record.snapshot).await?;
    let key = String::from_utf8_lossy(&snapshot).into_owned();
    Ok(if is_canvas_base_key(&key) { Some(key) } else { None })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredRevision {
    pub revision: Revision,
    pub content: String,
}

/// Records a restore. Text content is returned for the caller to write; a
/// canvas must already be restored through its live room, and the new
/// revision points at the restored revision's own (immutable) base.
pub(crate) async fn restore_revision(
    s: &SpaceStore,
    document_id: &str,
    rev: i64,
    message: Option<&str>,
) -> Result<Option<RestoredRevision>> {
    let Some(content) = get_revision_content(s, document_id, rev).await? else {
        return Ok(None);
    };
    let document = revised_document(s, document_id).await?;
    if document.readonly {
        return Err(readonly_error(document_id));
    }
    let canvas_key = get_canvas_revision_base_key(s, document_id, rev).await?;
    let content = match canvas_key {
        Some(_) => content,
        None => {
            prepare_document_content(s, document.document_type.as_deref(), &content).into_owned()
        }
    };

    let restored_message = match message {
        Some(message) if !message.is_empty() => message.to_owned(),
        _ => format!("Restored from revision {rev}"),
    };

    let mut log = CreateAuditLogParams::new(document_id, AuditEvent::Restore);
    log.space_id = Some(s.space_id.clone());
    log.revision_id = Some(rev);
    log.details = Some(AuditDetails::message(restored_message.clone()));
    create_audit_log(s, log).await?;

    let revision = create_revision(
        s,
        document_id,
        &content,
        CreateRevisionOptions {
            message: Some(restored_message),
            parent_rev: None,
            kind: Some(RevisionKind::Restore),
            canvas_base_key: canvas_key,
        },
    )
    .await?;
    Ok(Some(RestoredRevision { revision, content }))
}

pub(crate) async fn get_revision_metadata(
    s: &SpaceStore,
    document_id: &str,
    rev: i64,
) -> Result<Option<RevisionMetadata>> {
    let sql = format!(
        "SELECT {} FROM revision WHERE document_id = ? AND rev = ?",
        RevisionMetadata::COLUMNS
    );
    s.db.query_opt(&sql, params![document_id, rev], RevisionMetadata::from_row).await
}

pub(crate) async fn list_revision_metadata(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Vec<RevisionMetadata>> {
    let sql = format!(
        "SELECT {} FROM revision WHERE document_id = ? ORDER BY rev DESC",
        RevisionMetadata::COLUMNS
    );
    s.db.query_all(&sql, params![document_id], RevisionMetadata::from_row).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brotli_round_trip() {
        let text = "hello <b>revision</b> ".repeat(50);
        let compressed = compress_blocking(text.as_bytes().to_vec()).unwrap();
        assert!(compressed.len() < text.len());
        assert_eq!(decompress_revision_content(&compressed).unwrap(), text);
    }

    #[test]
    fn snapshot_keys_are_per_revision() {
        assert_eq!(revision_snapshot_key("d", "rev_1"), "revisions/d/rev_1");
        assert!(coalesces_with_previous(RevisionKind::Checkpoint));
        assert!(!coalesces_with_previous(RevisionKind::Restore));
    }
}
