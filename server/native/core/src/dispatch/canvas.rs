use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

/// Storage-level canvas operations. Live canvases are read and written by the
/// server's working sets; nothing here holds or mutates one.
pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "canvas.readSnapshot" => {
            space.canvases().snapshot(args.str("documentId")?).await?
        }
        "canvas.migrate" => {
            space.canvases().migrate().await?;
            Value::Null
        }
        "canvas.baseKey" => to_value(
            space.canvases().base_key(args.str("documentId")?).await?,
        )?,
        "canvas.commitBaseKey" => serde_json::json!(
            space.canvases().commit_base_key(args.str("documentId")?,
                args.str("from")?,
                args.str("to")?,
            )
            .await?
        ),
        "canvas.garbage" => serde_json::json!(
            space.canvases().collect_garbage(args.str("documentId")?).await?
        ),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
