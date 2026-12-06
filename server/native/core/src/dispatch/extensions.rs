use serde_json::Value;

use vektor_core::space::extensions::{self, CreateExtensionOptions, ExtensionSource};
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

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn encode_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[(n >> 18) as usize] as char);
        out.push(BASE64_ALPHABET[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            BASE64_ALPHABET[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            BASE64_ALPHABET[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let extensions = || space.extensions();
    let value = match method {
        "extensions.list" => to_value(extensions().list(args.bool("includeDisabled")).await?)?,
        "extensions.listWithErrors" => {
            let (extensions, errors) = extensions::list_extensions_with_errors(
                space.store(),
                args.bool("includeDisabled"),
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
            match extensions::get_extension_package(space.store(), args.str("id")?).await? {
                Some(package) => Value::String(encode_base64(&package)),
                None => Value::Null,
            }
        }
        "extensions.findForRoute" => {
            match extensions::find_extension_for_route(space.store(), args.str("routePath")?)
                .await?
            {
                Some((extension, route)) => serde_json::json!({
                    "extension": to_value(extension)?,
                    "route": route,
                }),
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
        _ => return Ok(None),
    };
    Ok(Some(value))
}
