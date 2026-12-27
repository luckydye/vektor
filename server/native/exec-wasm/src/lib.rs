#[path = "../../exec/src/module.rs"]
mod module;

use serde_json::json;
use wasm_bindgen::prelude::*;

/// Empty, but the generated `__wbg_reset_state` calls it.
#[wasm_bindgen(start)]
pub fn start() {}

/// The module or `{ error }` as JSON, so that only a crash throws.
#[wasm_bindgen(js_name = parseJsModule)]
pub fn parse_js_module(source: &str) -> String {
    module::parse(source).unwrap_or_else(|error| json!({ "error": error })).to_string()
}
