use serde_json::Value;

use vektor_core::canvas::{migrate, snapshot as canvas_snapshot, store as canvas_store};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

/// Storage-level canvas operations. Live canvases are read and written by the
/// server's working sets; nothing here holds or mutates one.
pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "canvas.storeContent" => to_value(
            canvas_snapshot::store_canvas_content(
                space.store(),
                args.str("documentId")?,
                args.str("content")?,
            )
            .await?,
        )?,
        "canvas.readSnapshot" => {
            canvas_snapshot::read_canvas_snapshot(space.store(), args.str("documentId")?).await?
        }
        "canvas.migrate" => {
            migrate::migrate_canvases(space.store()).await?;
            Value::Null
        }
        "canvas.baseKey" => to_value(
            canvas_store::canvas_base_key(space.store(), args.str("documentId")?).await?,
        )?,
        "canvas.commitBaseKey" => serde_json::json!(
            canvas_store::commit_base_key(
                space.store(),
                args.str("documentId")?,
                args.str("from")?,
                args.str("to")?,
            )
            .await?
        ),
        "canvas.garbage" => serde_json::json!(
            canvas_store::collect_canvas_garbage(space.store(), args.str("documentId")?).await?
        ),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
