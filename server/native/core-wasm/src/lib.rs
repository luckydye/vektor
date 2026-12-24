#[path = "../../core/src/calls.rs"]
mod calls;
#[path = "../../core/src/dispatch/mod.rs"]
mod dispatch;
#[path = "../../core/src/reservations.rs"]
mod reservations;

mod body;
mod platform;
mod space;

use js_sys::Uint8Array;
use wasm_bindgen::prelude::*;

use vektor_core::documents::serialization::{deserialize_to_update, serialize_update};
use vektor_core::files::uploads;

pub use body::CoreBody;
pub use platform::CorePlatform;
pub use space::CoreSpace;

type Js<T> = Result<T, JsValue>;

fn js_err(error: vektor_core::Error) -> JsValue {
    js_sys::Error::new(&error.to_string()).into()
}

#[wasm_bindgen(js_name = serializeDoc)]
pub fn serialize_doc(format: &str, update: &[u8], sanitize: Option<bool>) -> Js<String> {
    let format = calls::content_format(format).map_err(js_err)?;
    serialize_update(format, update, sanitize.unwrap_or(false)).map_err(js_err)
}

#[wasm_bindgen(js_name = deserializeDoc)]
pub fn deserialize_doc(format: &str, content: &str) -> Js<Uint8Array> {
    let format = calls::content_format(format).map_err(js_err)?;
    Ok(Uint8Array::from(&deserialize_to_update(format, content)[..]))
}

#[wasm_bindgen(js_name = isSafeUploadPath)]
pub fn is_safe_upload_path(path: &str) -> bool {
    uploads::is_safe_upload_path(path)
}

#[wasm_bindgen(js_name = uploadKeyFromUrl)]
pub fn upload_key_from_url(space_id: &str, url: Option<String>) -> Option<String> {
    uploads::UploadUrls::default().key(space_id, url.as_deref())
}
