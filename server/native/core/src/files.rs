use std::sync::Mutex;

use async_trait::async_trait;
use napi::bindgen_prelude::{Buffer, Promise, Result};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi_derive::napi;

use vektor_core::files::ingest::PdfText;
use vektor_core::files::transforms::{ImageTransformOptions, ImageTransformer, ServeTransformed};
use vektor_core::files::uploads;

use crate::napi_err;
use crate::platform::CorePlatform;

pub type PdfCallback = ThreadsafeFunction<Buffer, ErrorStrategy::Fatal>;
pub type ImageCallback = ThreadsafeFunction<(Buffer, String), ErrorStrategy::Fatal>;

fn callback_error(error: napi::Error) -> vektor_core::Error {
    vektor_core::Error::other(format!("file callback: {error}"))
}

/// The native image and PDF addons, reached through JavaScript.
pub struct JsFiles {
    pdf: Mutex<Option<PdfCallback>>,
    image: Mutex<Option<ImageCallback>>,
}

impl JsFiles {
    pub fn new(pdf: PdfCallback, image: ImageCallback) -> Self {
        Self { pdf: Mutex::new(Some(pdf)), image: Mutex::new(Some(image)) }
    }

    pub fn abort(&self) {
        if let Some(callback) = self.pdf.lock().expect("pdf callback poisoned").take() {
            let _ = callback.abort();
        }
        if let Some(callback) = self.image.lock().expect("image callback poisoned").take() {
            let _ = callback.abort();
        }
    }
}

#[async_trait]
impl PdfText for JsFiles {
    async fn markdown(&self, pdf: &[u8]) -> vektor_core::Result<Option<String>> {
        let callback = self
            .pdf
            .lock()
            .expect("pdf callback poisoned")
            .clone()
            .ok_or_else(|| vektor_core::Error::other("pdf callback closed"))?;
        let promise = callback
            .call_async::<Promise<Option<String>>>(Buffer::from(pdf.to_vec()))
            .await
            .map_err(callback_error)?;
        promise.await.map_err(callback_error)
    }
}

#[async_trait]
impl ImageTransformer for JsFiles {
    async fn transform(
        &self,
        input: &[u8],
        options: &ImageTransformOptions,
    ) -> vektor_core::Result<Option<Vec<u8>>> {
        let callback = self
            .image
            .lock()
            .expect("image callback poisoned")
            .clone()
            .ok_or_else(|| vektor_core::Error::other("image callback closed"))?;
        let options = serde_json::json!({
            "w": options.w,
            "h": options.h,
            "format": options.format,
            "quality": options.quality,
        })
        .to_string();
        let promise = callback
            .call_async::<Promise<Option<Buffer>>>((Buffer::from(input.to_vec()), options))
            .await
            .map_err(callback_error)?;
        let output = promise.await.map_err(callback_error)?;
        Ok(output.map(|buffer| buffer.to_vec()))
    }
}

#[napi]
pub fn is_safe_upload_path(path: String) -> bool {
    uploads::is_safe_upload_path(&path)
}

#[napi]
pub fn upload_key_from_url(space_id: String, url: Option<String>) -> Option<String> {
    uploads::UploadUrls::default().key(&space_id, url.as_deref())
}

#[napi(object)]
pub struct CoreTransformedFile {
    /// "file", "invalidPath", "notFound" or "failed" when the original is too large to serve instead.
    pub outcome: String,
    pub body: Option<Buffer>,
    pub content_type: Option<String>,
    pub extension: Option<String>,
    pub cache_control: Option<String>,
}

impl CoreTransformedFile {
    fn without_body(outcome: &str) -> Self {
        Self {
            outcome: outcome.to_owned(),
            body: None,
            content_type: None,
            extension: None,
            cache_control: None,
        }
    }
}

#[napi]
impl CorePlatform {
    /// Serves a resized or converted image; null when the query asks for no transform.
    #[napi]
    pub async fn serve_transformed(
        &self,
        space_id: String,
        path: String,
        query: String,
    ) -> Result<Option<CoreTransformedFile>> {
        let served =
            self.inner.serve_transformed(&space_id, &path, &query).await.map_err(napi_err)?;
        Ok(served.map(|served| match served {
            ServeTransformed::InvalidPath => CoreTransformedFile::without_body("invalidPath"),
            ServeTransformed::NotFound => CoreTransformedFile::without_body("notFound"),
            ServeTransformed::TooLargeToFallBack => CoreTransformedFile::without_body("failed"),
            ServeTransformed::File(file) => CoreTransformedFile {
                outcome: "file".to_owned(),
                body: Some(Buffer::from(file.bytes)),
                content_type: Some(file.content_type),
                extension: Some(file.extension),
                cache_control: Some(file.cache_control.to_owned()),
            },
        }))
    }
}
