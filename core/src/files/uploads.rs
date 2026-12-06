//! Upload path validation. Port of `server/src/files/uploads.ts`.

use super::transform_url::url_pathname;
use crate::wire::{decode_uri_component, encode_uri_component};

/// `/^[a-zA-Z0-9_-]+$/`
pub fn is_safe_upload_id_part(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// `/^[a-zA-Z0-9._-]+$/`
fn is_safe_upload_path_part(part: &str) -> bool {
    !part.is_empty()
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

pub fn is_safe_upload_path(value: &str) -> bool {
    if value.is_empty() || value.starts_with('/') || value.contains('\\') {
        return false;
    }
    value
        .split('/')
        .all(|part| part != "." && part != ".." && is_safe_upload_path_part(part))
}

/// The path an upload is served at: `/api/v1/spaces/{spaceId}/uploads/{key}`.
pub fn upload_url(space_id: &str, key: &str) -> String {
    format!("{}{key}", upload_url_prefix(space_id))
}

fn upload_url_prefix(space_id: &str) -> String {
    format!("/api/v1/spaces/{}/uploads/", encode_uri_component(space_id))
}

/// Extract the storage key from an internal upload URL, e.g.
/// `/api/v1/spaces/{spaceId}/uploads/ab/abc123.png` -> `ab/abc123.png`.
/// `None` for external URLs, other spaces' uploads, and unsafe keys.
pub fn upload_key_from_url(space_id: &str, url: Option<&str>) -> Option<String> {
    let url = url.filter(|u| !u.is_empty())?;
    let pathname = url_pathname(url)?;

    let rest = pathname.strip_prefix(&upload_url_prefix(space_id))?;
    let key = decode_uri_component(rest)?;
    if is_safe_upload_path(&key) {
        Some(key)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn id_parts() {
        assert!(is_safe_upload_id_part("abc_DEF-1"));
        assert!(!is_safe_upload_id_part(""));
        assert!(!is_safe_upload_id_part("a.b"));
        assert!(!is_safe_upload_id_part("a\n"));
    }

    #[test]
    fn paths() {
        assert!(is_safe_upload_path("ab/abc123.png"));
        assert!(!is_safe_upload_path(""));
        assert!(!is_safe_upload_path("/ab/x.png"));
        assert!(!is_safe_upload_path("ab\\x.png"));
        assert!(!is_safe_upload_path("../x.png"));
        assert!(!is_safe_upload_path("ab//x.png"));
        assert!(!is_safe_upload_path("a b/x.png"));
        assert!(!is_safe_upload_path("./x"));
    }

    #[test]
    fn key_from_url() {
        let url = &upload_url("space_1", "ab/abc123.png");
        assert_eq!(url, "/api/v1/spaces/space_1/uploads/ab/abc123.png");
        assert_eq!(upload_key_from_url("space_1", Some(url)).as_deref(), Some("ab/abc123.png"));
        assert_eq!(
            upload_key_from_url("space_1", Some(&format!("https://h.example{url}?w=320")))
                .as_deref(),
            Some("ab/abc123.png")
        );
        assert_eq!(upload_key_from_url("space_2", Some(url)), None);
        assert_eq!(upload_key_from_url("space_1", None), None);
        assert_eq!(
            upload_key_from_url("space_1", Some("/api/v1/spaces/space_1/uploads/%2e%2e/x")),
            None
        );
        assert_eq!(upload_key_from_url("space_1", Some("/api/v1/spaces/space_1/uploads/%zz")), None);
    }
}
