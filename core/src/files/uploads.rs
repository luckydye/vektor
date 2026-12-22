use crate::wire::{decode_uri_component, encode_uri_component};

pub fn is_safe_upload_id_part(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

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

fn url_pathname(url: &str) -> Option<String> {
    let url = url.trim_start();
    let without_fragment = url.split('#').next().unwrap_or("");
    let without_query = without_fragment.split('?').next().unwrap_or("");

    let has_scheme = {
        let mut chars = without_query.chars();
        match chars.next() {
            Some(c) if c.is_ascii_alphabetic() => {
                let mut found = false;
                for c in chars {
                    if c == ':' {
                        found = true;
                        break;
                    }
                    if !(c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') {
                        break;
                    }
                }
                found
            }
            _ => false,
        }
    };

    let after_authority = |rest: &str| -> String {
        match rest.find('/') {
            Some(i) => rest[i..].to_owned(),
            None => "/".to_owned(),
        }
    };

    if has_scheme {
        let rest = &without_query[without_query.find(':')? + 1..];
        if let Some(rest) = rest.strip_prefix("//") {
            return Some(after_authority(rest));
        }
        return Some(rest.to_owned());
    }
    if let Some(rest) = without_query.strip_prefix("//") {
        return Some(after_authority(rest));
    }
    if without_query.starts_with('/') {
        Some(without_query.to_owned())
    } else {
        Some(format!("/{without_query}"))
    }
}

/// Where uploads are served from; `{space}` stands for the space id.
#[derive(Debug, Clone)]
pub struct UploadUrls(pub String);

impl Default for UploadUrls {
    fn default() -> Self {
        Self("/api/v1/spaces/{space}/uploads/".to_owned())
    }
}

impl UploadUrls {
    pub fn prefix(&self, space_id: &str) -> String {
        self.0.replace("{space}", &encode_uri_component(space_id))
    }

    pub fn url(&self, space_id: &str, key: &str) -> String {
        format!("{}{key}", self.prefix(space_id))
    }

    pub fn key(&self, space_id: &str, url: Option<&str>) -> Option<String> {
        let pathname = url_pathname(url.filter(|u| !u.is_empty())?)?;
        let prefix = url_pathname(&self.prefix(space_id))?;
        let key = decode_uri_component(pathname.strip_prefix(&prefix)?)?;
        is_safe_upload_path(&key).then_some(key)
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
        let urls = UploadUrls::default();
        let url = &urls.url("space_1", "ab/abc123.png");
        assert_eq!(url, "/api/v1/spaces/space_1/uploads/ab/abc123.png");
        assert_eq!(urls.key("space_1", Some(url)).as_deref(), Some("ab/abc123.png"));
        assert_eq!(
            urls.key("space_1", Some(&format!("https://h.example{url}?w=320")))
                .as_deref(),
            Some("ab/abc123.png")
        );
        assert_eq!(urls.key("space_2", Some(url)), None);
        assert_eq!(urls.key("space_1", None), None);
        assert_eq!(
            urls.key("space_1", Some("/api/v1/spaces/space_1/uploads/%2e%2e/x")),
            None
        );
        assert_eq!(urls.key("space_1", Some("/api/v1/spaces/space_1/uploads/%zz")), None);

        let own = UploadUrls("https://cdn.example/{space}/".to_owned());
        let url = own.url("space_1", "ab/x.png");
        assert_eq!(url, "https://cdn.example/space_1/ab/x.png");
        assert_eq!(own.key("space_1", Some(&url)).as_deref(), Some("ab/x.png"));
    }
}
