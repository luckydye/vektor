//! Turning document text into an embedding vector, and back.
//! Port of `server/src/search/embedding.ts`.
//!
//! No database access: callers read and write the stored columns themselves.
//! The embedding itself is a platform capability, see [`Embedder`]. Vectors are
//! handled as `f64` internally: the TS server stores `number[]` (f32 values
//! widened to doubles) as JSON text in `document.search_embedding`, and ranking
//! math must be numerically identical.

use async_trait::async_trait;
use serde_json::{Map, Value};

use crate::{Error, Result};
use crate::documents::properties::json_property_text;
use crate::wire;

/// The platform's embedding runtime.
#[async_trait]
pub trait Embedder: Send + Sync {
    fn model(&self) -> &str;
    async fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>>;
}

/// The text a document is indexed (and embedded) from.
pub fn build_document_search_text(
    content: &str,
    properties: &Map<String, Value>,
    file_text: Option<&str>,
) -> String {
    let title = match properties.get("title") {
        Some(value) => json_property_text(value).trim().to_string(),
        None => String::new(),
    };
    let property_text = properties
        .iter()
        .map(|(key, value)| format!("{}: {}", key, json_property_text(value)))
        .collect::<Vec<String>>()
        .join("\n");

    let parts: Vec<&str> = vec![
        title.as_str(),
        title.as_str(),
        property_text.as_str(),
        content,
        file_text.unwrap_or(""),
    ];
    parts
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<&str>>()
        .join("\n\n")
}

pub async fn embed_text(embedder: &dyn Embedder, text: &str) -> Result<Vec<f64>> {
    let texts = vec![text.to_string()];
    let embeddings = embedder.embed(&texts).await?;
    match embeddings.into_iter().next() {
        Some(vector) => Ok(vector.into_iter().map(|v| v as f64).collect()),
        None => Err(Error::other("The embedder returned no vector")),
    }
}

/// The vector a search query is compared against documents by, or `None` when
/// the embedding runtime is unavailable: search then falls back to keyword
/// matching rather than failing.
pub async fn embed_search_query(embedder: &dyn Embedder, query: &str) -> Option<Vec<f64>> {
    embed_text(embedder, query.trim()).await.ok()
}

/// `Number(item) || 0` for one JSON array item.
fn embedding_item(item: &Value) -> f64 {
    let number = match item {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(0.0)
            }
        }
        Value::Bool(true) => 1.0,
        _ => 0.0,
    };
    if number.is_nan() {
        0.0
    } else {
        number
    }
}

/// Parse the stored TEXT encoding (a JSON array of numbers); `None` for a
/// missing, empty or malformed value.
pub fn parse_embedding(value: Option<&str>) -> Option<Vec<f64>> {
    let text = value?;
    if text.is_empty() {
        return None;
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Array(items)) => Some(items.iter().map(embedding_item).collect()),
        _ => None,
    }
}

/// `JSON.stringify(embedding)`: `[0.1,-0.25,...]`, no spaces.
pub fn serialize_embedding(embedding: &[f64]) -> String {
    let items: Vec<String> = embedding
        .iter()
        .map(|v| if v.is_finite() { wire::number_to_string(*v) } else { "null".to_string() })
        .collect();
    format!("[{}]", items.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_the_stored_encoding() {
        let vector = vec![0.25_f32 as f64, -0.1_f32 as f64, 0.0, 1.0];
        let text = serialize_embedding(&vector);
        assert_eq!(parse_embedding(Some(&text)), Some(vector));
    }

    #[test]
    fn parses_loosely_like_the_ts() {
        assert_eq!(parse_embedding(None), None);
        assert_eq!(parse_embedding(Some("")), None);
        assert_eq!(parse_embedding(Some("{}")), None);
        assert_eq!(parse_embedding(Some("nope")), None);
        assert_eq!(
            parse_embedding(Some(r#"[1,"2",null,"x",true]"#)),
            Some(vec![1.0, 2.0, 0.0, 0.0, 1.0])
        );
    }

    #[test]
    fn builds_search_text() {
        let mut properties = Map::new();
        properties.insert("title".into(), Value::String(" Hello ".into()));
        properties.insert(
            "tags".into(),
            Value::Array(vec![Value::String("a".into()), Value::String("b".into())]),
        );
        let text = build_document_search_text("body", &properties, Some("[f]\nx"));
        assert_eq!(text, "Hello\n\nHello\n\ntitle:  Hello \ntags: a, b\n\nbody\n\n[f]\nx");
        assert_eq!(build_document_search_text("", &Map::new(), None), "");
    }
}
