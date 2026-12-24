#[allow(dead_code)]
#[path = "../../pdf/src/reader.rs"]
mod reader;

use wasm_bindgen::prelude::*;

/// Empty, but the generated `__wbg_reset_state` calls it.
#[wasm_bindgen(start)]
pub fn start() {}

#[wasm_bindgen(getter_with_clone, js_name = PdfInspection)]
pub struct Inspection {
    #[wasm_bindgen(js_name = pdfType)]
    pub pdf_type: String,
    #[wasm_bindgen(js_name = pageCount)]
    pub page_count: u32,
    #[wasm_bindgen(js_name = needsOcr)]
    pub needs_ocr: bool,
    pub markdown: String,
}

#[wasm_bindgen]
pub fn inspect(bytes: &[u8]) -> Result<Inspection, JsError> {
    let result = reader::inspect(bytes).map_err(|error| JsError::new(&error))?;
    Ok(Inspection {
        pdf_type: result.pdf_type.to_string(),
        page_count: result.page_count,
        needs_ocr: result.needs_ocr,
        markdown: result.markdown,
    })
}

#[wasm_bindgen(getter_with_clone, js_name = PdfPage)]
pub struct Page {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    #[wasm_bindgen(js_name = pageCount)]
    pub page_count: u32,
}

#[wasm_bindgen(js_name = renderPage)]
pub fn render_page(bytes: Vec<u8>, page: u32, max_width: u32) -> Result<Page, JsError> {
    let result =
        reader::render_page(bytes, page, max_width).map_err(|error| JsError::new(&error))?;
    Ok(Page {
        png: result.png,
        width: result.width,
        height: result.height,
        page_count: result.page_count,
    })
}
