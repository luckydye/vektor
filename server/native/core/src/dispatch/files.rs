use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let files = || space.files();
    let value = match method {
        "files.get" => match files().get(args.str("path")?).await? {
            Some(file) => to_value(file)?,
            None => Value::Null,
        },
        "files.getMany" => {
            let paths = args.strings("paths")?;
            to_value(files().get_many(&paths).await?)?
        }
        "files.listByReference" => {
            to_value(files().list_by_reference(args.str("referenceId")?).await?)?
        }
        "files.delete" => serde_json::json!(files().delete(args.str("path")?).await?),
        "files.claimText" => to_value(files().claim_text().await?)?,
        "files.finishText" => {
            to_value(files().finish_text(args.str("path")?, args.opt_str("text")).await?)?
        }
        "files.nextTextAt" => to_value(files().next_text_at().await?)?,
        "files.imageDimensions" => {
            match space.files().image_dimensions(args.opt_str("url"),
            )
            .await?
            {
                Some(dimensions) => to_value(dimensions)?,
                None => Value::Null,
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
