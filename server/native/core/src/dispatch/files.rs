use serde_json::Value;

use vektor_core::files::store::FileIndexWrite;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn entry(args: &Args) -> Result<FileIndexWrite> {
    Ok(FileIndexWrite {
        path: args.string("path")?,
        document_id: args.opt_string("documentId"),
        original_name: args.opt_string("originalName").unwrap_or_default(),
        mime_type: args.opt_string("mimeType"),
        size: args.i64("size")?,
        width: args.opt_i64("width"),
        height: args.opt_i64("height"),
        url: args.string("url")?,
        extracted_text: args.opt_string("extractedText"),
    })
}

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
        "files.set" => {
            files().set(entry(args)?).await?;
            Value::Null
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
