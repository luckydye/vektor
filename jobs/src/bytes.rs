#[cfg(feature = "engine")]
use serde_json::Map;
use serde_json::{json, Value};

use crate::{Error, Result};

pub const BYTES_KEY: &str = "__bytes";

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

#[cfg(feature = "engine")]
pub fn object(value: Option<Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(object)) => object,
        _ => Map::new(),
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            B64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a') as u32 + 26),
            b'0'..=b'9' => Some((c - b'0') as u32 + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let src: Vec<u8> = text
        .bytes()
        .filter(|c| !c.is_ascii_whitespace() && *c != b'=')
        .collect();
    let mut out = Vec::with_capacity(src.len() / 4 * 3 + 3);
    for chunk in src.chunks(4) {
        if chunk.len() < 2 {
            return None;
        }
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() {
            n |= val(*c)? << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}
