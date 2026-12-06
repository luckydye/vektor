use std::fmt::Write as _;

use serde_json::Value;

use vektor_core::documents::revisions::{self, CreateRevisionOptions, RestoredRevision, Revision};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

/// Revision snapshots are skipped by `Revision`'s serialisation; carry the raw
/// inline bytes as hex so the caller can rebuild the `Buffer` it returns.
fn snapshot_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn revision_value(revision: &Revision) -> Result<Value> {
    let mut value = to_value(revision)?;
    if let Value::Object(map) = &mut value {
        map.insert(
            "snapshot".to_owned(),
            Value::String(snapshot_hex(&revision.snapshot)),
        );
    }
    Ok(value)
}

fn restored_value(restored: &RestoredRevision) -> Result<Value> {
    let mut value = to_value(restored)?;
    if let Value::Object(map) = &mut value {
        map.insert("revision".to_owned(), revision_value(&restored.revision)?);
    }
    Ok(value)
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let handle = || space.revisions();
    let value = match method {
        "revisions.list" => to_value(handle().list(args.str("documentId")?).await?)?,
        "revisions.get" => match handle()
            .get(args.str("documentId")?, args.i64("rev")?)
            .await?
        {
            Some(revision) => revision_value(&revision)?,
            None => Value::Null,
        },
        "revisions.getMetadata" => {
            match revisions::get_revision_metadata(
                space.store(),
                args.str("documentId")?,
                args.i64("rev")?,
            )
            .await?
            {
                Some(metadata) => to_value(metadata)?,
                None => Value::Null,
            }
        }
        "revisions.getContent" => {
            match revisions::get_revision_content(
                space.store(),
                args.str("documentId")?,
                args.i64("rev")?,
            )
            .await?
            {
                Some(content) => Value::String(content),
                None => Value::Null,
            }
        }
        "revisions.canvasBaseKey" => {
            match revisions::get_canvas_revision_base_key(
                space.store(),
                args.str("documentId")?,
                args.i64("rev")?,
            )
            .await?
            {
                Some(key) => Value::String(key),
                None => Value::Null,
            }
        }
        "revisions.latestCreatedAt" => {
            match revisions::get_latest_revision_created_at(space.store(), args.str("documentId")?)
                .await?
            {
                Some(created_at) => Value::from(created_at),
                None => Value::Null,
            }
        }
        "revisions.create" => {
            let options: CreateRevisionOptions = args.opt_json("options")?.unwrap_or_default();
            let created = handle()
                .create(args.str("documentId")?, args.str("content")?, options)
                .await?;
            revision_value(&created)?
        }
        "revisions.restore" => match handle()
            .restore(
                args.str("documentId")?,
                args.i64("rev")?,
                args.opt_str("message"),
            )
            .await?
        {
            Some(restored) => restored_value(&restored)?,
            None => Value::Null,
        },
        "revisions.deleteSnapshots" => {
            revisions::delete_revision_snapshots(space.store(), args.str("documentId")?).await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
