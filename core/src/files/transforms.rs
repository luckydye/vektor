use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use bytes::Bytes;

use super::transform_url::{is_transformable_extension, TransformFormat};
pub use super::transform_url::{with_transform_params, TRANSFORMABLE_EXTENSIONS};
use crate::blob::{contained_key, delete_prefix, BlobStore};
use crate::Result;
use crate::wire;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageTransformOptions {
    pub w: u32,
    pub h: u32,
    pub format: String,
    pub quality: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageMetadata {
    pub width: u32,
    pub height: u32,
    pub format: String,
}

#[async_trait]
pub trait ImageTransformer: Send + Sync {
    async fn transform(
        &self,
        input: &[u8],
        options: &ImageTransformOptions,
    ) -> Result<Option<Vec<u8>>>;

    async fn metadata(&self, input: &[u8]) -> Result<ImageMetadata>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransformParams {
    pub w: u32,
    pub h: u32,
    pub format: Option<TransformFormat>,
    pub quality: u32,
}

const ALLOWED_DIMENSIONS: [f64; 6] = [160.0, 320.0, 640.0, 960.0, 1280.0, 1920.0];
const FIXED_QUALITY: u32 = 80;

pub const MAX_UNTRANSFORMED_FALLBACK: usize = 2 * 1024 * 1024;

fn snap_to_preset(value: f64, presets: &[f64]) -> u32 {
    if value <= 0.0 {
        return 0;
    }
    let mut best = presets[0];
    for &preset in &presets[1..] {
        if (preset - value).abs() < (best - value).abs() {
            best = preset;
        }
    }
    best as u32
}

fn query_get<'a>(search: &'a [(String, String)], name: &str) -> Option<&'a str> {
    search.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

pub fn parse_transform_params(
    search: &[(String, String)],
    ext: &str,
) -> Option<TransformParams> {
    if !is_transformable_extension(ext) {
        return None;
    }

    let w_raw = query_get(search, "w").filter(|v| !v.is_empty());
    let h_raw = query_get(search, "h").filter(|v| !v.is_empty());
    let format_raw = query_get(search, "format").filter(|v| !v.is_empty());

    let dimension = |raw: Option<&str>| -> u32 {
        match raw {
            Some(raw) => {
                let floored = wire::parse_number(raw).floor();
                let clamped = if floored.is_nan() { f64::NAN } else { floored.max(0.0) };
                snap_to_preset(clamped, &ALLOWED_DIMENSIONS)
            }
            None => 0,
        }
    };

    let w = dimension(w_raw);
    let h = dimension(h_raw);
    let format = format_raw.and_then(TransformFormat::parse);
    let quality = FIXED_QUALITY;

    if w == 0 && h == 0 && format.is_none() {
        return None;
    }
    if w_raw.map_or(false, |raw| wire::parse_number(raw).is_nan())
        || h_raw.map_or(false, |raw| wire::parse_number(raw).is_nan())
    {
        return None;
    }

    Some(TransformParams { w, h, format, quality })
}

pub fn transform_cache_key(original_path: &str, params: &TransformParams) -> String {
    let output_ext = match params.format {
        Some(TransformFormat::Jpeg) => "jpg".to_owned(),
        Some(format) => format.as_str().to_owned(),
        None => original_path.rsplit('.').next().unwrap_or("").to_lowercase(),
    };

    let format_part = params.format.map_or("orig", |f| f.as_str());
    format!(
        "{original_path}_{}x{}_{}_q{}.{}",
        params.w, params.h, format_part, params.quality, output_ext
    )
}

pub async fn apply_transform(
    transformer: &dyn ImageTransformer,
    input: &[u8],
    params: &TransformParams,
) -> Option<Vec<u8>> {
    let options = ImageTransformOptions {
        w: params.w,
        h: params.h,
        format: params.format.map_or(String::new(), |f| f.as_str().to_owned()),
        quality: params.quality,
    };
    transformer.transform(input, &options).await.unwrap_or(None)
}

pub async fn delete_transform_variants(
    cache: &dyn BlobStore,
    space_id: &str,
    original_path: &str,
) -> Result<()> {
    delete_prefix(cache, space_id, original_path).await?;
    Ok(())
}

fn purging() -> &'static Mutex<HashSet<String>> {
    static PURGING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    PURGING.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn queue_transform_purge(cache: Arc<dyn BlobStore>, space_id: &str, original_path: &str) {
    let key = format!("{space_id}/{original_path}");
    {
        let mut running = purging().lock().expect("purging poisoned");
        if !running.insert(key.clone()) {
            return;
        }
    }

    let space_id = space_id.to_owned();
    let original_path = original_path.to_owned();
    tokio::spawn(async move {
        tokio::task::yield_now().await;
        let _ = delete_transform_variants(cache.as_ref(), &space_id, &original_path).await;
        purging().lock().expect("purging poisoned").remove(&key);
    });
}

#[derive(Debug, Clone)]
pub struct TransformedFile {
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub extension: String,
    pub cache_control: &'static str,
    pub is_fallback: bool,
}

#[derive(Debug, Clone)]
pub enum ServeTransformed {
    InvalidPath,
    NotFound,
    TooLargeToFallBack,
    File(TransformedFile),
}

pub async fn serve_transformed(
    transformer: &dyn ImageTransformer,
    cache: &dyn BlobStore,
    storage: &dyn BlobStore,
    space_id: &str,
    original_path: &str,
    params: &TransformParams,
) -> Result<ServeTransformed> {
    let cache_key = transform_cache_key(original_path, params);

    if contained_key(space_id, &cache_key).is_none() {
        return Ok(ServeTransformed::InvalidPath);
    }

    let output_ext = cache_key.rsplit('.').next().unwrap_or("").to_owned();
    let mime_type = super::file_types::mime_type_for_known_extension(&output_ext).unwrap_or("image/jpeg").to_owned();

    if let Some(cached) = cache.read(space_id, &cache_key).await? {
        return Ok(ServeTransformed::File(TransformedFile {
            bytes: cached.to_vec(),
            content_type: mime_type,
            extension: output_ext,
            cache_control: "private, max-age=3600",
            is_fallback: false,
        }));
    }

    let original = match storage.read(space_id, original_path).await? {
        Some(original) => original,
        None => return Ok(ServeTransformed::NotFound),
    };

    let buffer = match apply_transform(transformer, &original, params).await {
        Some(buffer) => buffer,
        None => {
            let orig_ext = original_path.rsplit('.').next().unwrap_or("").to_lowercase();

            if original.len() > MAX_UNTRANSFORMED_FALLBACK {
                return Ok(ServeTransformed::TooLargeToFallBack);
            }

            return Ok(ServeTransformed::File(TransformedFile {
                bytes: original.to_vec(),
                content_type: super::file_types::mime_type_for_known_extension(&orig_ext)
                    .unwrap_or("application/octet-stream")
                    .to_owned(),
                extension: orig_ext,
                cache_control: "private, no-store",
                is_fallback: true,
            }));
        }
    };

    let _ = cache.put(space_id, &cache_key, Bytes::from(buffer.clone())).await;

    Ok(ServeTransformed::File(TransformedFile {
        bytes: buffer,
        content_type: mime_type,
        extension: output_ext,
        cache_control: "private, max-age=3600",
        is_fallback: false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn snaps_to_presets() {
        let p = parse_transform_params(&q(&[("w", "300")]), "png").unwrap();
        assert_eq!(p, TransformParams { w: 320, h: 0, format: None, quality: 80 });
        let p = parse_transform_params(&q(&[("w", "5000"), ("h", "100")]), "JPG").unwrap();
        assert_eq!((p.w, p.h), (1920, 160));
        let p = parse_transform_params(&q(&[("w", "240")]), "png").unwrap();
        assert_eq!(p.w, 160);
        let p = parse_transform_params(&q(&[("w", "639.9")]), "png").unwrap();
        assert_eq!(p.w, 640);
    }

    #[test]
    fn rejects_unusable_input() {
        assert!(parse_transform_params(&q(&[("w", "300")]), "svg").is_none());
        assert!(parse_transform_params(&q(&[]), "png").is_none());
        assert!(parse_transform_params(&q(&[("w", "abc")]), "png").is_none());
        assert!(parse_transform_params(&q(&[("w", "abc"), ("format", "webp")]), "png").is_none());
        assert!(parse_transform_params(&q(&[("w", "0")]), "png").is_none());
        assert!(parse_transform_params(&q(&[("w", "-5")]), "png").is_none());
        assert!(parse_transform_params(&q(&[("format", "gif")]), "png").is_none());
    }

    #[test]
    fn format_only_is_enough() {
        let p = parse_transform_params(&q(&[("format", "webp")]), "png").unwrap();
        assert_eq!(p.format, Some(TransformFormat::Webp));
        assert_eq!((p.w, p.h), (0, 0));
    }

    #[test]
    fn cache_keys() {
        let p = TransformParams { w: 800, h: 0, format: Some(TransformFormat::Webp), quality: 80 };
        assert_eq!(
            transform_cache_key("ab/abc123.jpg", &p),
            "ab/abc123.jpg_800x0_webp_q80.webp"
        );
        let p = TransformParams { w: 320, h: 0, format: None, quality: 80 };
        assert_eq!(transform_cache_key("ab/abc123.PNG", &p), "ab/abc123.PNG_320x0_orig_q80.png");
        let p = TransformParams { w: 0, h: 160, format: Some(TransformFormat::Jpeg), quality: 80 };
        assert_eq!(transform_cache_key("ab/x.png", &p), "ab/x.png_0x160_jpeg_q80.jpg");
    }
}
