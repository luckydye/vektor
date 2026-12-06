use serde_json::Value;

use vektor_core::canvas::snapshot as canvas_snapshot;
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
        "canvas.open" => to_value(canvas().open())?,
        "canvas.close" => {
            canvas().close(args.str("documentId")?);
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
