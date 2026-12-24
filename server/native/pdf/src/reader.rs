//! What the addon and the WebAssembly build share.

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};

/// Keep extracted markdown in check: the caller stores it in the file index.
const MAX_MARKDOWN_CHARS: usize = 512_000;

fn truncate_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((offset, _)) => &text[..offset],
        None => text,
    }
}

pub struct Inspection {
    pub pdf_type: &'static str,
    pub confidence: f64,
    pub page_count: u32,
    pub needs_ocr: bool,
    pub has_encoding_issues: bool,
    pub markdown: String,
}

pub fn inspect(bytes: &[u8]) -> Result<Inspection, String> {
    let result = pdf_inspector::process_pdf_mem(bytes).map_err(|error| error.to_string())?;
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

    Ok(Inspection {
        pdf_type,
        confidence: result.confidence as f64,
        page_count: result.page_count,
        needs_ocr: !matches!(result.pdf_type, pdf_inspector::PdfType::TextBased),
        has_encoding_issues: result.has_encoding_issues,
        markdown,
    })
}

pub struct PageRender {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub page_count: u32,
}

/// Render one page (1-indexed) of a PDF into a PNG, scaled so its width is at
/// most `max_width` device pixels (0 keeps the natural page size).
pub fn render_page(bytes: Vec<u8>, page: u32, max_width: u32) -> Result<PageRender, String> {
    let pdf = Pdf::new(bytes).map_err(|error| error.to_string())?;
    let pages = pdf.pages();
    let page_count = pages.len() as u32;
    if page == 0 || page > page_count {
        return Err(format!(
            "page {page} is out of range, document has {page_count} pages"
        ));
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
    let (width, height) = (pixmap.width() as u32, pixmap.height() as u32);
    let png = pixmap.into_png().map_err(|error| error.to_string())?;

    Ok(PageRender {
        png,
        width,
        height,
        page_count,
    })
}
