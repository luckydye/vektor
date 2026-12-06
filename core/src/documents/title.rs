use serde::Serialize;

use super::icons::document_type_icon;
use super::properties::{property_value_to_text, DocumentProperties, DocumentPropertyValue};

pub fn document_title(properties: Option<&DocumentProperties>, untitled: &str) -> String {
    let title = properties
        .and_then(|props| props.get("title"))
        .and_then(DocumentPropertyValue::from_json);
    match title {
        Some(DocumentPropertyValue::Text(text)) if text.is_empty() => untitled.to_owned(),
        Some(value) => property_value_to_text(&value),
        None => untitled.to_owned(),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DocumentOption {
    pub id: String,
    pub label: String,
    pub icon: &'static str,
}

pub fn document_option(
    id: &str,
    document_type: Option<&str>,
    properties: Option<&DocumentProperties>,
    untitled: &str,
) -> DocumentOption {
    DocumentOption {
        id: id.to_owned(),
        label: document_title(properties, untitled),
        icon: document_type_icon(document_type),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn title_or_fallback() {
        let props = json!({"title": "Hello"}).as_object().unwrap().clone();
        assert_eq!(document_title(Some(&props), "Untitled"), "Hello");
        assert_eq!(document_title(None, "Untitled"), "Untitled");
        let empty = json!({"title": ""}).as_object().unwrap().clone();
        assert_eq!(document_title(Some(&empty), "Untitled"), "Untitled");
    }
}
