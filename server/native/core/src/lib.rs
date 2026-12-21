mod body;
mod dispatch;
mod files;
mod git;
mod platform;
mod reservations;
mod space;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use vektor_core::documents::serialization::{
    deserialize_to_update, serialize_update, CollaborationContentFormat,
};

pub use body::CoreBody;
pub use platform::CorePlatform;
pub use space::CoreSpace;

pub(crate) fn napi_err(error: vektor_core::Error) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}

fn parse_content_format(format: &str) -> napi::Result<CollaborationContentFormat> {
    match format {
        "html" => Ok(CollaborationContentFormat::Html),
        "source-code" => Ok(CollaborationContentFormat::SourceCode),
        other => Err(napi::Error::from_reason(format!(
            "invalid: unknown collaboration content format \"{other}\""
        ))),
    }
}

#[napi]
pub async fn serialize_doc(
    format: String,
    update: Buffer,
    sanitize: Option<bool>,
) -> napi::Result<String> {
    let format = parse_content_format(&format)?;
    let bytes = update.to_vec();
    let sanitize = sanitize.unwrap_or(false);
    napi::tokio::task::spawn_blocking(move || serialize_update(format, &bytes, sanitize))
        .await
        .map_err(|e| napi::Error::from_reason(format!("serialize_doc task failed: {e}")))?
        .map_err(napi_err)
}

#[napi]
pub async fn deserialize_doc(format: String, content: String) -> napi::Result<Buffer> {
    let format = parse_content_format(&format)?;
    let bytes =
        napi::tokio::task::spawn_blocking(move || deserialize_to_update(format, &content))
            .await
            .map_err(|e| napi::Error::from_reason(format!("deserialize_doc task failed: {e}")))?;
    Ok(Buffer::from(bytes))
}
