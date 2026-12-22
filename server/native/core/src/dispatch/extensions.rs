use serde_json::Value;

use vektor_core::space::extensions::{CreateExtensionOptions, ExtensionSource};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn options(args: &Args) -> CreateExtensionOptions {
    CreateExtensionOptions {
        source: args.opt_str("source").and_then(ExtensionSource::parse),
        source_ref: args.opt_string("sourceRef"),
        source_publisher: args.opt_string("sourcePublisher"),
    }
}

fn package(args: &Args) -> Result<Vec<u8>> {
    match args.opt_str("package") {
        Some(encoded) => vektor_core::wire::decode_base64(encoded)
            .ok_or_else(|| Error::invalid("extension package is not base64")),
        None => Ok(Vec::new()),
    }
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let extensions = || space.extensions();
    let value = match method {
        "extensions.listWithErrors" => {
            let (extensions, errors) = space.extensions().list_with_errors(args.bool("includeDisabled"),
            )
            .await?;
            serde_json::json!({
                "extensions": to_value(extensions)?,
                "errors": to_value(errors)?,
            })
        }
        "extensions.get" => match extensions()
            .get(args.str("id")?, args.bool("includeDisabled"))
            .await?
        {
            Some(extension) => to_value(extension)?,
            None => Value::Null,
        },
        "extensions.package" => {
            match space.extensions().package(args.str("id")?).await? {
                Some(package) => Value::String(vektor_core::wire::encode_base64(&package)),
                None => Value::Null,
            }
        }
        "extensions.create" => to_value(
            extensions()
                .create(args.str("id")?, &package(args)?, &options(args))
                .await?,
        )?,
        "extensions.update" => match extensions()
            .update(args.str("id")?, &package(args)?, &options(args))
            .await?
        {
            Some(extension) => to_value(extension)?,
            None => Value::Null,
        },
        "extensions.setEnabled" => match extensions()
            .set_enabled(args.str("id")?, args.bool("enabled"))
            .await?
        {
            Some(extension) => to_value(extension)?,
            None => Value::Null,
        },
        "extensions.delete" => serde_json::json!(extensions().delete(args.str("id")?).await?),
        "extensions.versions" => to_value(extensions().versions(args.str("id")?).await?)?,
        "extensions.restoreVersion" => {
            to_value(extensions().restore_version(args.str("id")?, args.i64("versionId")?).await?)?
        }
        "extensions.drafts" => to_value(extensions().drafts().await?)?,
        "extensions.draftPackage" => {
            to_value(
                extensions()
                    .draft_package(args.str("id")?)
                    .await?
                    .map(|package| vektor_core::wire::encode_base64(&package)),
            )?
        }
        "extensions.saveDraft" => {
            to_value(extensions().save_draft(args.str("id")?, &package(args)?).await?)?
        }
        "extensions.applyDraft" => {
            to_value(extensions().apply_draft(args.str("id")?, args.str("expected")?).await?)?
        }
        "extensions.discardDraft" => {
            serde_json::json!(extensions().discard_draft(args.str("id")?).await?)
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
