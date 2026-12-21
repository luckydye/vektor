
pub const TRANSFORMABLE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif"];

pub fn is_transformable_extension(ext: &str) -> bool {
    TRANSFORMABLE_EXTENSIONS.contains(&ext.to_lowercase().as_str())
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
