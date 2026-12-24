mod reader;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi(object)]
pub struct PdfInspectResult {
    /// "text_based", "scanned", "image_based" or "mixed".
    pub pdf_type: String,
    pub confidence: f64,
    pub page_count: u32,
    /// True when the pages carry no usable text layer and only a rendered
    /// image (or OCR) can read them.
    pub needs_ocr: bool,
    pub has_encoding_issues: bool,
    /// Document markdown from the text layer, empty for scanned documents.
    pub markdown: String,
}

#[napi]
pub fn pdf_inspect(input: Buffer) -> napi::Result<PdfInspectResult> {
    let result = reader::inspect(&input).map_err(napi::Error::from_reason)?;
    Ok(PdfInspectResult {
        pdf_type: result.pdf_type.to_string(),
        confidence: result.confidence,
        page_count: result.page_count,
        needs_ocr: result.needs_ocr,
        has_encoding_issues: result.has_encoding_issues,
        markdown: result.markdown,
    })
}

#[napi(object)]
pub struct PdfPageRender {
    pub png: Buffer,
    pub width: u32,
    pub height: u32,
    pub page_count: u32,
}

/// Render one page (1-indexed) of a PDF into a PNG, scaled so its width is at
/// most `max_width` device pixels (0 keeps the natural page size).
#[napi]
pub fn pdf_render_page(input: Buffer, page: u32, max_width: u32) -> napi::Result<PdfPageRender> {
    let result =
        reader::render_page(input.to_vec(), page, max_width).map_err(napi::Error::from_reason)?;
    Ok(PdfPageRender {
        png: result.png.into(),
        width: result.width,
        height: result.height,
        page_count: result.page_count,
    })
}
