use serde_json::Value;

use vektor_core::space::extensions::{CreateExtensionOptions, ExtensionSource};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn options(args: &Args) -> CreateExtensionOptions {
    CreateExtensionOptions {
        source: args.opt_str("source").and_then(ExtensionSource::parse),
        source_ref: args.opt_string("sourceRef"),
        source_publisher: args.opt_string("sourcePublisher"),
    }
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let extensions = || space.extensions();
    let value = match method {
        "extensions.list" => to_value(extensions().list(args.bool("includeDisabled")).await?)?,
        "extensions.get" => match extensions()
            .get(args.str("id")?, args.bool("includeDisabled"))
            .await?
        {
            Some(extension) => to_value(extension)?,
            None => Value::Null,
        },
        "extensions.create" => {
            let package = args
                .get("package")
                .and_then(Value::as_str)
                .map(|value| value.as_bytes().to_vec())
                .unwrap_or_default();
            to_value(
                extensions()
                    .create(args.str("id")?, &package, &options(args))
                    .await?,
            )?
        }
        "extensions.update" => {
            let package = args
                .get("package")
                .and_then(Value::as_str)
                .map(|value| value.as_bytes().to_vec())
                .unwrap_or_default();
            match extensions()
                .update(args.str("id")?, &package, &options(args))
                .await?
            {
                Some(extension) => to_value(extension)?,
                None => Value::Null,
            }
        }
        "extensions.setEnabled" => match extensions()
            .set_enabled(args.str("id")?, args.bool("enabled"))
            .await?
        {
            Some(extension) => to_value(extension)?,
            None => Value::Null,
        },
        "extensions.delete" => serde_json::json!(extensions().delete(args.str("id")?).await?),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
