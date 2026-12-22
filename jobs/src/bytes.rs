use serde_json::{json, Map, Value};

use crate::vm::marshal::{base64_decode, base64_encode, BYTES_KEY};
use crate::{Error, Result};

pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

pub fn wrap(bytes: &[u8]) -> Value {
    json!({ BYTES_KEY: base64_encode(bytes) })
}

pub fn unwrap(value: Option<&Value>) -> Result<Vec<u8>> {
    Ok(match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(text)) => text.as_bytes().to_vec(),
        Some(Value::Object(object)) if object.get(BYTES_KEY).is_some_and(Value::is_string) => {
            base64_decode(object[BYTES_KEY].as_str().unwrap_or_default())
                .ok_or_else(|| Error::new("bytes are not valid base64"))?
        }
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_f64().map(|number| number as i64 as u8))
            .collect::<Option<_>>()
            .ok_or_else(|| Error::new("an array of bytes may hold only numbers"))?,
        Some(other) => other.to_string().into_bytes(),
    })
}

pub fn check_size(bytes: usize, what: &str) -> Result<()> {
    if bytes > MAX_PAYLOAD_BYTES {
        return Err(Error::new(format!(
            "{what} is {bytes} bytes, over the {MAX_PAYLOAD_BYTES} byte limit"
        )));
    }
    Ok(())
}

pub fn text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

pub fn object(value: Option<Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(object)) => object,
        _ => Map::new(),
    }
}
