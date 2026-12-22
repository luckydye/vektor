use serde_json::{json, Value};

use crate::db::SpaceStore;
use crate::canvas::base::{
    body_markdown, object_to_item, object_type, write_base_from_snapshot, CanvasObject,
    EXTENSION_STATE_TYPE,
};
use crate::canvas::store::{open_committed_canvas, read_all_canvas_objects, read_base_objects};
use crate::documents::stored_content::StoredDocumentContent;
use crate::{Error, Result};

pub fn objects_to_snapshot(objects: Vec<CanvasObject>) -> Result<Value> {
    let mut shapes: Vec<Value> = Vec::new();
    let mut strokes: Vec<Value> = Vec::new();
    for object in objects {
        if object_type(&object).as_deref() == Some(EXTENSION_STATE_TYPE) {
            continue;
        }
        let text = match &object.body {
            Some(body) => Some(body_markdown(Some(body))?),
            None => None,
        };
        let (is_stroke, item) = object_to_item(&object, text)?;
        if is_stroke {
            strokes.push(Value::Object(item));
        } else {
            shapes.push(Value::Object(item));
        }
    }
    Ok(json!({ "version": 1, "shapes": shapes, "strokes": strokes }))
}

/// Reads the canvas as committed to storage. The server process owns live
/// canvases and may hold edits that are not flushed yet; it reads those
/// through its own working set instead of this.
pub(crate) async fn read_canvas_snapshot(s: &SpaceStore, document_id: &str) -> Result<Value> {
    let canvas = open_committed_canvas(s, document_id).await?;
    let objects = read_all_canvas_objects(&canvas).await?;
    objects_to_snapshot(objects)
}

pub(crate) async fn read_base_snapshot(s: &SpaceStore, base_key: &str) -> Result<Value> {
    let objects = read_base_objects(s, base_key).await?;
    objects_to_snapshot(objects)
}

pub fn parse_canvas_snapshot(content: &str) -> Result<Value> {
    if content.trim().is_empty() {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    let parsed: Value = serde_json::from_str(content)?;
    match parsed {
        Value::Object(_) => Ok(parsed),
        _ => Err(Error::Other(
            "Canvas content must be an object with shapes and strokes".to_owned(),
        )),
    }
}

pub(crate) async fn store_canvas_content(
    s: &SpaceStore,
    document_id: &str,
    content: &str,
) -> Result<StoredDocumentContent> {
    let snapshot = parse_canvas_snapshot(content)?;
    let base = write_base_from_snapshot(s, document_id, &snapshot, 0).await?;
    Ok(StoredDocumentContent {
        document_id: document_id.to_owned(),
        content: content.to_owned(),
        content_key: Some(base.key),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_snapshot_content() {
        assert_eq!(parse_canvas_snapshot("  ").unwrap(), json!({}));
        assert_eq!(parse_canvas_snapshot(r#"{"shapes":[]}"#).unwrap(), json!({"shapes": []}));
        assert!(parse_canvas_snapshot("[]").is_err());
        assert!(parse_canvas_snapshot("null").is_err());
        assert!(parse_canvas_snapshot("{").is_err());
    }

    #[test]
    fn empty_objects_make_an_empty_snapshot() {
        assert_eq!(
            objects_to_snapshot(Vec::new()).unwrap(),
            json!({"version": 1, "shapes": [], "strokes": []})
        );
    }
}
