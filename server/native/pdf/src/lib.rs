use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

fn err(message: impl ToString) -> napi::Error {
    napi::Error::from_reason(message.to_string())
}

/// Keep extracted markdown in check: the caller stores it in the file index.
const MAX_MARKDOWN_CHARS: usize = 512_000;

fn truncate_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((offset, _)) => &text[..offset],
        None => text,
    }
}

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
    let result = pdf_inspector::process_pdf_mem(&input).map_err(err)?;
    let pdf_type = match result.pdf_type {
        pdf_inspector::PdfType::TextBased => "text_based",
        pdf_inspector::PdfType::Scanned => "scanned",
        pdf_inspector::PdfType::ImageBased => "image_based",
        pdf_inspector::PdfType::Mixed => "mixed",
    };
    let markdown = result
        .markdown
        .as_deref()
        .map(|text| truncate_chars(text, MAX_MARKDOWN_CHARS).to_string())
        .unwrap_or_default();

    Ok(PdfInspectResult {
        pdf_type: pdf_type.to_string(),
        confidence: result.confidence as f64,
        page_count: result.page_count,
        needs_ocr: !matches!(result.pdf_type, pdf_inspector::PdfType::TextBased),
        has_encoding_issues: result.has_encoding_issues,
        markdown,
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
    let pdf = Pdf::new(input.to_vec()).map_err(err)?;
    let pages = pdf.pages();
    let page_count = pages.len() as u32;
    if page == 0 || page > page_count {
        return Err(err(format!(
            "page {page} is out of range, document has {page_count} pages"
        )));
    }
    let page_ref = &pages[(page - 1) as usize];
    let (width, _height) = page_ref.render_dimensions();
    let scale = if max_width > 0 && width > max_width as f32 {
        max_width as f32 / width
    } else {
        1.0
    };

    // One cache per call: renders are independent requests, and the cache
    // borrows the document, so it cannot outlive this function anyway.
    let cache = RenderCache::new();
    let pixmap = render(
        page_ref,
        &cache,
        &InterpreterSettings::default(),
        &RenderSettings::default(),
        &PixmapSettings {
            x_scale: scale,
            y_scale: scale,
            bg_color: WHITE,
        },
    );
    let (png_width, png_height) = (pixmap.width(), pixmap.height());
    let png = pixmap.into_png().map_err(err)?;

    Ok(PdfPageRender {
        png: png.into(),
        width: png_width as u32,
        height: png_height as u32,
        page_count,
    })
}
