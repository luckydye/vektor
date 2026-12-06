//! File classification and content types. Port of `server/src/files/fileTypes.ts`.
//!
//! The TS functions take a browser `File`; here they take the file's name and
//! MIME type (`File.name`, `File.type`, empty when unknown).

pub const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg"];
pub const VIDEO_EXTENSIONS: &[&str] =
    &["mp4", "webm", "mov", "m4v", "avi", "mkv", "ogv", "ogg"];
pub const VIDEO_MIME_TYPES: &[&str] = &[
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-msvideo",
    "video/x-matroska",
    "video/ogg",
];
pub const AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "m4a", "aac", "flac", "oga", "opus"];
pub const AUDIO_MIME_TYPES: &[&str] = &[
    "audio/mpeg",
    "audio/wav",
    "audio/x-wav",
    "audio/mp4",
    "audio/aac",
    "audio/flac",
    "audio/ogg",
    "audio/opus",
];

/// 3D model formats the preview can render.
pub const MODEL_EXTENSIONS: &[&str] = &["obj", "gltf", "glb"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaType {
    Image,
    Video,
    Audio,
}

/// `name.split(".").pop()?.toLowerCase()`: the text after the last dot, or the
/// whole name when it has none.
pub fn extension_of(name: &str) -> String {
    name.rsplit('.').next().unwrap_or("").to_lowercase()
}

/// A URL or path without its query and fragment.
pub fn without_query(value: &str) -> &str {
    value.split(['?', '#']).next().unwrap_or("")
}

pub fn is_model_file(name: &str) -> bool {
    MODEL_EXTENSIONS.contains(&extension_of(name).as_str())
}

pub fn is_model_source(value: Option<&str>) -> bool {
    MODEL_EXTENSIONS.contains(&extension_of(without_query(value.unwrap_or(""))).as_str())
}

pub fn is_image_file(name: &str, mime_type: &str) -> bool {
    if mime_type.starts_with("image/") {
        return true;
    }
    IMAGE_EXTENSIONS.contains(&extension_of(name).as_str())
}

pub fn is_video_file(name: &str, mime_type: &str) -> bool {
    if mime_type.starts_with("video/") {
        return true;
    }
    if VIDEO_MIME_TYPES.contains(&mime_type) {
        return true;
    }
    VIDEO_EXTENSIONS.contains(&extension_of(name).as_str())
}

pub fn is_audio_file(name: &str, mime_type: &str) -> bool {
    if mime_type.starts_with("audio/") {
        return true;
    }
    if AUDIO_MIME_TYPES.contains(&mime_type) {
        return true;
    }
    AUDIO_EXTENSIONS.contains(&extension_of(name).as_str())
}

pub fn is_media_file(name: &str, mime_type: &str) -> bool {
    is_video_file(name, mime_type)
        || is_image_file(name, mime_type)
        || is_audio_file(name, mime_type)
}

/// Whether a stored upload's extension is passive media. The server-side twin of
/// [`is_media_file`], for routes that only have the key and not the file.
pub fn is_media_extension(extension: Option<&str>) -> bool {
    let ext = match extension {
        Some(e) if !e.is_empty() => e.to_lowercase(),
        _ => return false,
    };
    let ext = ext.as_str();
    IMAGE_EXTENSIONS.contains(&ext)
        || VIDEO_EXTENSIONS.contains(&ext)
        || AUDIO_EXTENSIONS.contains(&ext)
}

pub fn media_type_for_file(name: &str, mime_type: &str) -> Option<MediaType> {
    // Audio mime types win over the video extension list so `.ogg`/`.oga`
    // audio (an extension shared with video containers) is not misread as video.
    if mime_type.starts_with("audio/") {
        return Some(MediaType::Audio);
    }
    if is_video_file(name, mime_type) {
        return Some(MediaType::Video);
    }
    if is_image_file(name, mime_type) {
        return Some(MediaType::Image);
    }
    if is_audio_file(name, mime_type) {
        return Some(MediaType::Audio);
    }
    None
}

/// Uploads return a path (e.g. "/api/...") or an absolute URL. `origin` is
/// `window.location.origin` in the browser.
pub fn to_absolute_upload_url(origin: &str, url: &str) -> String {
    if url.is_empty() {
        return url.to_owned();
    }
    if url.starts_with('/') {
        format!("{origin}{url}")
    } else {
        url.to_owned()
    }
}

/// Content type for a file extension, in the order of the TS `MIME_TYPES` record.
pub const MIME_TYPES: &[(&str, &str)] = &[
    // Images
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("png", "image/png"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("svg", "image/svg+xml"),
    // Videos
    ("mp4", "video/mp4"),
    ("webm", "video/webm"),
    ("mov", "video/quicktime"),
    ("m4v", "video/x-m4v"),
    ("ogv", "video/ogg"),
    // Documents
    ("pdf", "application/pdf"),
    (
        "docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
    ("doc", "application/msword"),
    (
        "pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ),
    ("ppt", "application/vnd.ms-powerpoint"),
    (
        "xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    ("xls", "application/vnd.ms-excel"),
    // Text
    ("md", "text/markdown"),
    ("txt", "text/plain"),
    ("csv", "text/csv"),
    ("json", "application/json"),
    // Archive
    ("zip", "application/zip"),
    // 3D models
    ("obj", "model/obj"),
];

/// The MIME type for an extension (`MIME_TYPES[ext]`), if one is mapped.
pub fn mime_type_for_known_extension(extension: &str) -> Option<&'static str> {
    let ext = extension.to_lowercase();
    MIME_TYPES.iter().find(|(e, _)| *e == ext).map(|(_, m)| *m)
}

pub fn mime_type_for_extension(extension: Option<&str>) -> &'static str {
    match extension {
        Some(e) if !e.is_empty() => {
            mime_type_for_known_extension(e).unwrap_or("application/octet-stream")
        }
        _ => "application/octet-stream",
    }
}

/// Content types for files a browser loads as parts of a page (an extension's
/// assets, a repository previewed as a website), on top of [`MIME_TYPES`]. Kept
/// apart from it: an upload must never be served as something a page would run.
pub const WEB_MIME_TYPES: &[(&str, &str)] = &[
    ("html", "text/html"),
    ("htm", "text/html"),
    ("css", "text/css"),
    ("js", "application/javascript"),
    ("mjs", "application/javascript"),
    ("woff", "font/woff"),
    ("woff2", "font/woff2"),
    ("ttf", "font/ttf"),
    ("wasm", "application/wasm"),
];

/// The content type a page's asset at `path` is served as (`webMimeTypeForPath`):
/// by the extension of its last segment, `application/octet-stream` when it has
/// none or an unknown one.
pub fn web_mime_type_for_path(path: &str) -> &'static str {
    let name = path.rsplit('/').next().unwrap_or("");
    if !name.contains('.') {
        return "application/octet-stream";
    }
    let extension = extension_of(name);
    WEB_MIME_TYPES
        .iter()
        .find(|(e, _)| *e == extension)
        .map(|(_, m)| *m)
        .or_else(|| MIME_TYPES.iter().find(|(e, _)| *e == extension).map(|(_, m)| *m))
        .unwrap_or("application/octet-stream")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_by_mime_then_extension() {
        assert!(is_image_file("x.bin", "image/avif"));
        assert!(is_image_file("A.PNG", ""));
        assert!(!is_image_file("a.mp4", ""));
        assert!(is_video_file("a.MKV", ""));
        assert!(is_audio_file("a.opus", ""));
        assert_eq!(media_type_for_file("a.ogg", "audio/ogg"), Some(MediaType::Audio));
        assert_eq!(media_type_for_file("a.ogg", ""), Some(MediaType::Video));
        assert_eq!(media_type_for_file("a.txt", ""), None);
    }

    #[test]
    fn model_sources_ignore_query_and_hash() {
        assert!(is_model_source(Some("/x/model.GLB?v=1#a")));
        assert!(!is_model_source(Some("/x/model.png")));
        assert!(!is_model_source(None));
        assert!(is_model_file("thing.obj"));
    }

    #[test]
    fn mime_lookup() {
        assert_eq!(mime_type_for_extension(Some("PNG")), "image/png");
        assert_eq!(mime_type_for_extension(Some("zzz")), "application/octet-stream");
        assert_eq!(mime_type_for_extension(None), "application/octet-stream");
        assert!(is_media_extension(Some("MP3")));
        assert!(!is_media_extension(Some("pdf")));
        assert!(!is_media_extension(None));
    }

    #[test]
    fn web_mime_lookup() {
        assert_eq!(web_mime_type_for_path("site/index.HTML"), "text/html");
        assert_eq!(web_mime_type_for_path("a/b.c/app.mjs"), "application/javascript");
        assert_eq!(web_mime_type_for_path("fonts/x.woff2"), "font/woff2");
        assert_eq!(web_mime_type_for_path("img/logo.png"), "image/png");
        assert_eq!(web_mime_type_for_path("a.b/README"), "application/octet-stream");
        assert_eq!(web_mime_type_for_path("x."), "application/octet-stream");
        assert_eq!(web_mime_type_for_path("x.zzz"), "application/octet-stream");
        // Uploads never get a type a page would run.
        assert_eq!(mime_type_for_extension(Some("html")), "application/octet-stream");
        assert_eq!(mime_type_for_extension(Some("js")), "application/octet-stream");
    }

    #[test]
    fn absolute_upload_url() {
        assert_eq!(to_absolute_upload_url("https://a.b", "/api/x"), "https://a.b/api/x");
        assert_eq!(to_absolute_upload_url("https://a.b", "https://c.d/x"), "https://c.d/x");
        assert_eq!(to_absolute_upload_url("https://a.b", ""), "");
    }
}
