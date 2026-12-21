use crate::canvas::base::{is_canvas_base_key, is_canvas_base_key_opt, write_base_from_snapshot};
use crate::canvas::snapshot::parse_canvas_snapshot;
use crate::db::SpaceStore;
use crate::params;
use crate::digest::sha256_hex;
use crate::documents::revisions::get_revision_content;
use crate::documents::stored_content::read_document_content;
use crate::Result;

/// Convert every canvas still stored as JSON into the object-store base format.
/// A canvas whose row already names a base is skipped, so an interrupted run
/// resumes where it stopped.
pub(crate) async fn migrate_canvases(s: &SpaceStore) -> Result<()> {
    let canvases: Vec<(String, String, Option<String>)> = s
        .db
        .query_all(
            "SELECT id, content, content_key FROM document WHERE type = 'canvas'",
            params![],
            |r| Ok((r.string(0)?, r.string(1)?, r.opt_string(2)?)),
        )
        .await?;

    for (document_id, content, content_key) in canvases {
        if is_canvas_base_key_opt(content_key.as_deref()) {
            continue;
        }
        if let Err(error) = migrate_canvas(s, &document_id, &content, content_key.as_deref()).await {
            eprintln!("canvas migration failed (space {}, document {}): {error}", s.space_id, document_id);
        }
    }
    Ok(())
}

async fn migrate_canvas(
    s: &SpaceStore,
    document_id: &str,
    content: &str,
    content_key: Option<&str>,
) -> Result<()> {
    migrate_revisions(s, document_id).await?;

    let body = read_document_content(s, content, content_key).await?;
    let snapshot = parse_canvas_snapshot(&body)?;
    let base = write_base_from_snapshot(s, document_id, &snapshot, 0).await?;
    // No change_seq move: the document's content is the same, only where it lives.
    s.db
        .execute(
            "UPDATE document SET content_key = ?, content = '' WHERE id = ?",
            params![base.key.as_str(), document_id],
        )
        .await?;
    if let Some(key) = content_key {
        s.blobs.delete(&s.space_id, key).await?;
    }
    Ok(())
}

async fn migrate_revisions(s: &SpaceStore, document_id: &str) -> Result<()> {
    let revisions: Vec<(String, i64, Option<Vec<u8>>)> = s
        .db
        .query_all(
            "SELECT id, rev, snapshot FROM revision WHERE document_id = ?",
            params![document_id],
            |r| Ok((r.string(0)?, r.i64(1)?, r.opt_blob(2)?)),
        )
        .await?;

    for (revision_id, rev, snapshot) in revisions {
        if snapshot
            .as_deref()
            .map(|bytes| is_canvas_base_key(&String::from_utf8_lossy(bytes)))
            .unwrap_or(false)
        {
            continue;
        }
        let Some(body) = get_revision_content(s, document_id, rev).await? else {
            return Err(crate::Error::Other(format!(
                "Revision {rev} of canvas {document_id} is unreadable"
            )));
        };
        let Ok(snapshot_value) = parse_canvas_snapshot(&body) else {
            // Not canvas JSON (e.g. a revision from before the doc was a canvas).
            continue;
        };
        let base = write_base_from_snapshot(s, document_id, &snapshot_value, 0).await?;
        let checksum = sha256_hex(base.key.as_bytes());
        s.db
            .execute(
                "UPDATE revision SET snapshot = ?, checksum = ? WHERE id = ?",
                params![base.key.as_bytes(), checksum, revision_id.as_str()],
            )
            .await?;
        if snapshot.map(|bytes| bytes.is_empty()).unwrap_or(false) {
            s.blobs
                .delete(&s.space_id, &format!("revisions/{document_id}/{revision_id}"))
                .await?;
        }
    }
    Ok(())
}
