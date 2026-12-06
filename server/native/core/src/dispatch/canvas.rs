use serde_json::Value;

use vektor_core::canvas::{migrate, snapshot as canvas_snapshot, store as canvas_store};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let canvas = || space.canvas();
    let value = match method {
        "canvas.snapshot" => canvas().snapshot(args.str("documentId")?).await?,
        "canvas.baseSnapshot" => {
            canvas_snapshot::read_base_snapshot(space.store(), args.str("baseKey")?).await?
        }
        "canvas.storeContent" => to_value(
            canvas_snapshot::store_canvas_content(
                space.store(),
                args.str("documentId")?,
                args.str("content")?,
            )
            .await?,
        )?,
        "canvas.setSnapshot" => to_value(
            canvas()
                .set_snapshot(
                    args.str("documentId")?,
                    args.get("next").unwrap_or(&Value::Null),
                )
                .await?,
        )?,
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
        "canvas.open" => to_value(canvas().open())?,
        "canvas.close" => {
            canvas().close(args.str("documentId")?);
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
