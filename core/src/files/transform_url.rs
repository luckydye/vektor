//! Transform query params on internal upload URLs. Port of `server/src/files/transformUrl.ts`.

const UPLOAD_PATH_PREFIX: &str = "/api/v1/spaces/";

pub const TRANSFORMABLE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif"];

/// Whether `ext` (any case) is an extension the server will resize.
pub fn is_transformable_extension(ext: &str) -> bool {
    TRANSFORMABLE_EXTENSIONS.contains(&ext.to_lowercase().as_str())
}

/// Whether a URL points at an image the server will both serve inline and
/// resize. Narrower than `IMAGE_EXTENSIONS`: an SVG is served as a download, so
/// it cannot be shown as a thumbnail.
pub fn is_transformable_image_url(url: Option<&str>) -> bool {
    let path = super::file_types::without_query(url.unwrap_or(""));
    is_transformable_extension(&super::file_types::extension_of(path))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransformFormat {
    Webp,
    Jpeg,
    Png,
}

impl TransformFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            TransformFormat::Webp => "webp",
            TransformFormat::Jpeg => "jpeg",
            TransformFormat::Png => "png",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "webp" => Some(TransformFormat::Webp),
            "jpeg" => Some(TransformFormat::Jpeg),
            "png" => Some(TransformFormat::Png),
            _ => None,
        }
    }
}

/// The `{ w?, format?, q? }` argument of `withTransformParams`; unset and `0`
/// are both falsy, as in TS.
#[derive(Debug, Clone, Copy, Default)]
pub struct TransformUrlParams {
    pub w: Option<u32>,
    pub format: Option<TransformFormat>,
    pub q: Option<u32>,
}

/// `new URL(url, "http://internal").pathname`, or `None` where the URL
/// constructor would throw. Dot segments and percent-encoding are not
/// normalised; callers only test the prefix and extension.
pub(crate) fn url_pathname(url: &str) -> Option<String> {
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
        // `mailto:x`, `data:...`: an opaque path.
        return Some(rest.to_owned());
    }
    if let Some(rest) = without_query.strip_prefix("//") {
        return Some(after_authority(rest));
    }
    if without_query.starts_with('/') {
        Some(without_query.to_owned())
    } else {
        // Relative to the base's root path.
        Some(format!("/{without_query}"))
    }
}

/// Append transform query params to an internal upload URL. Returns the URL
/// unchanged if it is external, an SVG, or already has a query string.
pub fn with_transform_params(url: &str, params: &TransformUrlParams) -> String {
    let pathname = match url_pathname(url) {
        Some(p) => p,
        None => return url.to_owned(),
    };

    if !pathname.starts_with(UPLOAD_PATH_PREFIX) {
        return url.to_owned();
    }

    let ext = pathname.rsplit('.').next().unwrap_or("");
    if !is_transformable_extension(ext) {
        return url.to_owned();
    }

    if url.contains('?') {
        return url.to_owned();
    }

    let mut pairs: Vec<String> = Vec::new();
    if let Some(w) = params.w.filter(|w| *w != 0) {
        pairs.push(format!("w={w}"));
    }
    if let Some(format) = params.format {
        pairs.push(format!("format={}", format.as_str()));
    }
    if let Some(q) = params.q.filter(|q| *q != 0) {
        pairs.push(format!("q={q}"));
    }

    if pairs.is_empty() {
        url.to_owned()
    } else {
        format!("{url}?{}", pairs.join("&"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transformable_urls() {
        assert!(is_transformable_image_url(Some("/api/v1/spaces/s/uploads/ab/x.PNG?w=1")));
        assert!(!is_transformable_image_url(Some("/x/a.svg")));
        assert!(!is_transformable_image_url(None));
    }

    #[test]
    fn appends_params_only_to_internal_images_without_query() {
        let p = TransformUrlParams { w: Some(320), format: Some(TransformFormat::Webp), q: None };
        let url = "/api/v1/spaces/s1/uploads/ab/x.png";
        assert_eq!(with_transform_params(url, &p), format!("{url}?w=320&format=webp"));
        assert_eq!(with_transform_params(&format!("{url}?w=1"), &p), format!("{url}?w=1"));
        assert_eq!(
            with_transform_params("/api/v1/spaces/s1/uploads/ab/x.svg", &p),
            "/api/v1/spaces/s1/uploads/ab/x.svg"
        );
        assert_eq!(
            with_transform_params("https://other.example/img.png", &p),
            "https://other.example/img.png"
        );
        assert_eq!(
            with_transform_params(url, &TransformUrlParams::default()),
            url
        );
        let abs = "https://h.example/api/v1/spaces/s1/uploads/ab/x.jpg";
        assert_eq!(
            with_transform_params(abs, &TransformUrlParams { w: None, format: None, q: Some(50) }),
            format!("{abs}?q=50")
        );
    }
}
