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
        "files.delete" => serde_json::json!(files().delete(args.str("path")?).await?),
        "files.imageDimensions" => {
            match vektor_core::files::store::get_upload_image_dimensions(
                space.store(),
                args.opt_str("url"),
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
