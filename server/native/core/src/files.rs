use napi_derive::napi;

use vektor_core::files::uploads;

#[napi]
pub fn is_safe_upload_path(path: String) -> bool {
    uploads::is_safe_upload_path(&path)
}

#[napi]
pub fn upload_key_from_url(space_id: String, url: Option<String>) -> Option<String> {
    uploads::UploadUrls::default().key(&space_id, url.as_deref())
}
