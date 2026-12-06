//! Port of `server/src/documents/edit.ts`.
//!
//! Applies line / regex / JSON-path edit operations to document content. The TS
//! throws `Error` with a user-facing message; here that is `Error::Invalid`.
//!
//! Fidelity note: `sub` patterns are JS regular expressions in the TS and Rust
//! `regex` syntax here (no lookaround or backreferences); replacement strings
//! follow JS `String.prototype.replace` rules (`$1`, `$&`, `$<name>`, ...).

use crate::wire;
use crate::error::{Error, Result};
use regex::{Captures, Regex, RegexBuilder};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum EditOperation {
    Insert { line: String, content: String },
    Replace { range: String, content: String },
    Delete { range: String },
    Sub { pattern: String, replacement: String },
    Set { path: String, value: Value },
    Unset { path: String },
    Push { path: String, value: Value },
}

#[derive(Debug, Clone, PartialEq)]
pub enum JsonPathSegment {
    Key(String),
    Index(u64),
}

impl JsonPathSegment {
    fn as_key(&self) -> String {
        match self {
            JsonPathSegment::Key(k) => k.clone(),
            JsonPathSegment::Index(i) => i.to_string(),
        }
    }
}

/// Parses a simplified jq path like `.a.b[0]["weird key"]` into segments.
pub fn parse_json_path(path: &str) -> Option<Vec<JsonPathSegment>> {
    if !path.starts_with('.') && !path.starts_with('[') {
        return None;
    }
    let chars: Vec<char> = path.chars().collect();
    let mut segments: Vec<JsonPathSegment> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '.' => {
                // \.([A-Za-z_$][\w$-]*)
                let start = i + 1;
                let first = *chars.get(start)?;
                if !(first.is_ascii_alphabetic() || first == '_' || first == '$') {
                    return None;
                }
                let mut j = start + 1;
                while j < chars.len()
                    && (chars[j].is_ascii_alphanumeric() || matches!(chars[j], '_' | '$' | '-'))
                {
                    j += 1;
                }
                segments.push(JsonPathSegment::Key(chars[start..j].iter().collect()));
                i = j;
            }
            '[' => {
                if chars.get(i + 1) == Some(&'"') {
                    // \["((?:[^"\\]|\\.)*)"\]
                    let mut j = i + 2;
                    let mut raw = String::new();
                    loop {
                        let c = *chars.get(j)?;
                        if c == '"' {
                            break;
                        }
                        if c == '\\' {
                            let escaped = *chars.get(j + 1)?;
                            if matches!(escaped, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                                return None;
                            }
                            raw.push(escaped);
                            j += 2;
                        } else {
                            raw.push(c);
                            j += 1;
                        }
                    }
                    if chars.get(j + 1) != Some(&']') {
                        return None;
                    }
                    segments.push(JsonPathSegment::Key(raw));
                    i = j + 2;
                } else {
                    // \[(\d+)\]
                    let mut j = i + 1;
                    while j < chars.len() && chars[j].is_ascii_digit() {
                        j += 1;
                    }
                    if j == i + 1 || chars.get(j) != Some(&']') {
                        return None;
                    }
                    let digits: String = chars[i + 1..j].iter().collect();
                    segments.push(JsonPathSegment::Index(digits.parse::<u64>().unwrap_or(u64::MAX)));
                    i = j + 1;
                }
            }
            _ => return None,
        }
    }
    if segments.is_empty() { None } else { Some(segments) }
}

/// Walks to the parent of the final segment. None if the path doesn't resolve.
fn resolve_json_parent<'a>(
    root: &'a mut Value,
    segments: &[JsonPathSegment],
) -> Option<(&'a mut Value, JsonPathSegment)> {
    let mut current: &mut Value = root;
    for segment in &segments[..segments.len() - 1] {
        let next: &mut Value = match segment {
            JsonPathSegment::Index(i) if current.is_array() => {
                current.as_array_mut()?.get_mut(*i as usize)?
            }
            _ if current.is_object() => {
                let key = segment.as_key();
                current.as_object_mut()?.get_mut(&key)?
            }
            _ => return None,
        };
        current = next;
    }
    let key = segments[segments.len() - 1].clone();
    if current.is_array() {
        return match key {
            JsonPathSegment::Index(_) => Some((current, key)),
            _ => None,
        };
    }
    if current.is_object() {
        return Some((current, key));
    }
    None
}

/// Parses a 1-based line reference (`5`, `$` for the line after the last).
fn parse_line_ref(reference: &str, line_count: usize) -> Option<usize> {
    if reference == "$" {
        return Some(line_count);
    }
    if reference.is_empty() || !reference.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let line = reference.parse::<f64>().ok()?;
    if line >= 1.0 && line <= line_count as f64 {
        Some(line as usize)
    } else {
        None
    }
}

/// Parses `<start>[:<end>]` into a 1-based inclusive range.
fn parse_line_range(reference: &str, line_count: usize) -> Option<(usize, usize)> {
    let parts: Vec<&str> = reference.split(':').collect();
    if parts.len() > 2 || parts[0].is_empty() {
        return None;
    }
    let start = parse_line_ref(parts[0], line_count)?;
    let end = match parts.get(1) {
        None => start,
        Some(end_ref) => parse_line_ref(end_ref, line_count)?,
    };
    if end < start { None } else { Some((start, end)) }
}

fn split_content_lines(content: &str) -> Vec<String> {
    let trimmed = content.strip_suffix('\n').unwrap_or(content);
    trimmed.split('\n').map(|s| s.to_string()).collect()
}

fn apply_json_operation(root: &mut Value, operation: &EditOperation) -> Result<()> {
    let (path, op) = match operation {
        EditOperation::Set { path, .. } => (path, "set"),
        EditOperation::Unset { path } => (path, "unset"),
        EditOperation::Push { path, .. } => (path, "push"),
        _ => return Ok(()),
    };
    let segments = parse_json_path(path).ok_or_else(|| Error::invalid(format!("invalid path '{}'", path)))?;
    let (parent, key) = resolve_json_parent(root, &segments)
        .ok_or_else(|| Error::invalid(format!("path '{}' does not resolve", path)))?;

    match op {
        "set" => {
            let value = match operation {
                EditOperation::Set { value, .. } => value.clone(),
                _ => Value::Null,
            };
            match parent {
                Value::Array(items) => {
                    let index = match key {
                        JsonPathSegment::Index(i) if i <= items.len() as u64 => i as usize,
                        _ => return Err(Error::invalid(format!("index out of bounds at '{}'", path))),
                    };
                    if index == items.len() {
                        items.push(value);
                    } else {
                        items[index] = value;
                    }
                }
                Value::Object(map) => {
                    map.insert(key.as_key(), value);
                }
                _ => {}
            }
            Ok(())
        }
        "unset" => {
            match parent {
                Value::Array(items) => {
                    let index = match key {
                        JsonPathSegment::Index(i) if i < items.len() as u64 => i as usize,
                        _ => return Err(Error::invalid(format!("index out of bounds at '{}'", path))),
                    };
                    items.remove(index);
                }
                Value::Object(map) => {
                    let name = key.as_key();
                    if !map.contains_key(&name) {
                        return Err(Error::invalid(format!("path '{}' does not resolve", path)));
                    }
                    // Rebuild to keep the remaining key order.
                    let mut rebuilt = serde_json::Map::new();
                    for (k, v) in std::mem::take(map) {
                        if k != name {
                            rebuilt.insert(k, v);
                        }
                    }
                    *map = rebuilt;
                }
                _ => {}
            }
            Ok(())
        }
        _ => {
            let pushed = match operation {
                EditOperation::Push { value, .. } => value.clone(),
                _ => Value::Null,
            };
            let target: Option<&mut Value> = match parent {
                Value::Array(items) => match key {
                    JsonPathSegment::Index(i) => items.get_mut(i as usize),
                    _ => None,
                },
                Value::Object(map) => map.get_mut(&key.as_key()),
                _ => None,
            };
            match target {
                Some(Value::Array(items)) => {
                    items.push(pushed);
                    Ok(())
                }
                _ => Err(Error::invalid(format!("'{}' is not an array", path))),
            }
        }
    }
}

/// Expands a JS replacement string (`$1`, `$&`, `` $` ``, `$'`, `$$`, `$<name>`).
fn expand_js_replacement(
    replacement: &str,
    caps: &Captures,
    haystack: &str,
    has_named_groups: bool,
) -> String {
    let whole = caps.get(0).unwrap();
    let group_count = caps.len() - 1;
    let chars: Vec<char> = replacement.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '$' || i + 1 >= chars.len() {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let next = chars[i + 1];
        match next {
            '$' => {
                out.push('$');
                i += 2;
            }
            '&' => {
                out.push_str(whole.as_str());
                i += 2;
            }
            '`' => {
                out.push_str(&haystack[..whole.start()]);
                i += 2;
            }
            '\'' => {
                out.push_str(&haystack[whole.end()..]);
                i += 2;
            }
            d if d.is_ascii_digit() => {
                let d1 = d.to_digit(10).unwrap() as usize;
                let two = chars
                    .get(i + 2)
                    .filter(|c| c.is_ascii_digit())
                    .map(|c| d1 * 10 + c.to_digit(10).unwrap() as usize);
                let (index, consumed) = match two {
                    Some(nn) if nn >= 1 && nn <= group_count => (Some(nn), 3),
                    _ if d1 >= 1 && d1 <= group_count => (Some(d1), 2),
                    _ => (None, 0),
                };
                match index {
                    Some(n) => {
                        if let Some(g) = caps.get(n) {
                            out.push_str(g.as_str());
                        }
                        i += consumed;
                    }
                    None => {
                        out.push('$');
                        i += 1;
                    }
                }
            }
            '<' if has_named_groups => {
                match chars[i + 2..].iter().position(|c| *c == '>') {
                    Some(close) => {
                        let name: String = chars[i + 2..i + 2 + close].iter().collect();
                        if let Some(g) = caps.name(&name) {
                            out.push_str(g.as_str());
                        }
                        i += 2 + close + 1;
                    }
                    None => {
                        out.push('$');
                        i += 1;
                    }
                }
            }
            _ => {
                out.push('$');
                i += 1;
            }
        }
    }
    out
}

/// Applies edit operations to document content. Line operations treat the
/// content as plain text/HTML; json operations require valid JSON.
pub fn apply_edit_operations(content: &str, operations: &[EditOperation]) -> Result<String> {
    let mut current = content.to_string();

    for operation in operations {
        match operation {
            EditOperation::Insert { line, content } => {
                let mut lines: Vec<String> = current.split('\n').map(|s| s.to_string()).collect();
                let at = parse_line_ref(line, lines.len() + 1)
                    .ok_or_else(|| Error::invalid(format!("invalid line '{}'", line)))?;
                let index = (at - 1).min(lines.len());
                let tail = lines.split_off(index);
                lines.extend(split_content_lines(content));
                lines.extend(tail);
                current = lines.join("\n");
            }
            EditOperation::Replace { range, content } => {
                current = splice_range(&current, range, split_content_lines(content))?;
            }
            EditOperation::Delete { range } => {
                current = splice_range(&current, range, Vec::new())?;
            }
            EditOperation::Sub { pattern, replacement } => {
                let regex: Regex = RegexBuilder::new(pattern)
                    .dot_matches_new_line(true)
                    .build()
                    .map_err(|_| Error::invalid(format!("invalid pattern '{}'", pattern)))?;
                let has_named = regex.capture_names().flatten().next().is_some();
                let next = regex
                    .replace_all(&current, |caps: &Captures| {
                        expand_js_replacement(replacement, caps, &current, has_named)
                    })
                    .into_owned();
                if next == current {
                    return Err(Error::invalid(format!("pattern '{}' did not match anything", pattern)));
                }
                current = next;
            }
            EditOperation::Set { .. } | EditOperation::Unset { .. } | EditOperation::Push { .. } => {
                let mut root: Value = serde_json::from_str(&current)
                    .map_err(|_| Error::invalid("document is not valid JSON"))?;
                apply_json_operation(&mut root, operation)?;
                current = serde_json::to_string_pretty(&root)
                    .map_err(|e| Error::Other(e.to_string()))?;
            }
        }
    }

    Ok(current)
}

fn splice_range(current: &str, range: &str, replacement: Vec<String>) -> Result<String> {
    let mut lines: Vec<String> = current.split('\n').map(|s| s.to_string()).collect();
    let (start, end) = parse_line_range(range, lines.len())
        .ok_or_else(|| Error::invalid(format!("invalid range '{}'", range)))?;
    let tail = lines.split_off(end);
    lines.truncate(start - 1);
    lines.extend(replacement);
    lines.extend(tail);
    Ok(lines.join("\n"))
}

fn string_field(record: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    record.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

/// Validates a request payload into edit operations.
pub fn parse_edit_operations(raw: &Value) -> Result<Vec<EditOperation>> {
    let items = match raw {
        Value::Array(items) if !items.is_empty() => items,
        _ => return Err(Error::invalid("operations must be a non-empty array")),
    };

    let mut out: Vec<EditOperation> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let record = match item {
            Value::Object(record) => record,
            _ => return Err(Error::invalid(format!("operations[{}] must be an object", index))),
        };
        let op = record.get("op");
        let op_name = op.and_then(|v| v.as_str()).unwrap_or("");
        let operation = match op_name {
            "insert" => match (string_field(record, "line"), string_field(record, "content")) {
                (Some(line), Some(content)) => EditOperation::Insert { line, content },
                _ => {
                    return Err(Error::invalid(format!(
                        "operations[{}]: insert requires line and content strings",
                        index
                    )))
                }
            },
            "replace" => match (string_field(record, "range"), string_field(record, "content")) {
                (Some(range), Some(content)) => EditOperation::Replace { range, content },
                _ => {
                    return Err(Error::invalid(format!(
                        "operations[{}]: replace requires range and content strings",
                        index
                    )))
                }
            },
            "sub" => {
                let pattern = match string_field(record, "pattern") {
                    Some(p) if !p.is_empty() => p,
                    _ => {
                        return Err(Error::invalid(format!(
                            "operations[{}]: sub requires a pattern string",
                            index
                        )))
                    }
                };
                let replacement = match record.get("replacement") {
                    None => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    Some(_) => {
                        return Err(Error::invalid(format!(
                            "operations[{}]: sub replacement must be a string",
                            index
                        )))
                    }
                };
                EditOperation::Sub { pattern, replacement }
            }
            "delete" => match string_field(record, "range") {
                Some(range) => EditOperation::Delete { range },
                None => {
                    return Err(Error::invalid(format!(
                        "operations[{}]: delete requires a range string",
                        index
                    )))
                }
            },
            "set" | "push" => {
                let path = string_field(record, "path");
                match (path, record.get("value")) {
                    (Some(path), Some(value)) => {
                        if op_name == "set" {
                            EditOperation::Set { path, value: value.clone() }
                        } else {
                            EditOperation::Push { path, value: value.clone() }
                        }
                    }
                    _ => {
                        return Err(Error::invalid(format!(
                            "operations[{}]: {} requires path and value",
                            index, op_name
                        )))
                    }
                }
            }
            "unset" => match string_field(record, "path") {
                Some(path) => EditOperation::Unset { path },
                None => {
                    return Err(Error::invalid(format!(
                        "operations[{}]: unset requires a path string",
                        index
                    )))
                }
            },
            _ => {
                let shown = match op {
                    None => "undefined".to_string(),
                    Some(v) => wire::value_to_string(v),
                };
                return Err(Error::invalid(format!("operations[{}]: unknown op '{}'", index, shown)));
            }
        };
        out.push(operation);
    }
    Ok(out)
}

#[allow(dead_code)]
fn _link() -> Value {
    wire::number_value(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn run(content: &str, ops: Vec<EditOperation>) -> Result<String> {
        apply_edit_operations(content, &ops)
    }

    #[test]
    fn parses_paths() {
        assert_eq!(
            parse_json_path(".a.b[0][\"weird key\"]"),
            Some(vec![
                JsonPathSegment::Key("a".into()),
                JsonPathSegment::Key("b".into()),
                JsonPathSegment::Index(0),
                JsonPathSegment::Key("weird key".into()),
            ])
        );
        assert_eq!(parse_json_path("a"), None);
        assert_eq!(parse_json_path(".a."), None);
    }

    #[test]
    fn line_operations() {
        let c = "a\nb\nc";
        assert_eq!(run(c, vec![EditOperation::Insert { line: "2".into(), content: "x\n".into() }]).unwrap(), "a\nx\nb\nc");
        assert_eq!(run(c, vec![EditOperation::Insert { line: "$".into(), content: "z".into() }]).unwrap(), "a\nb\nc\nz");
        assert_eq!(run(c, vec![EditOperation::Replace { range: "1:2".into(), content: "q".into() }]).unwrap(), "q\nc");
        assert_eq!(run(c, vec![EditOperation::Delete { range: "$".into() }]).unwrap(), "a\nb");
        assert!(run(c, vec![EditOperation::Delete { range: "9".into() }]).is_err());
    }

    #[test]
    fn sub_operation() {
        let ops = vec![EditOperation::Sub { pattern: "(b)".into(), replacement: "[$1$&$$]".into() }];
        assert_eq!(run("abc", ops).unwrap(), "a[bb$]c");
        let err = run("abc", vec![EditOperation::Sub { pattern: "z".into(), replacement: "".into() }]).unwrap_err();
        assert_eq!(err.to_string(), "invalid: pattern 'z' did not match anything");
    }

    #[test]
    fn json_operations() {
        let out = run(
            "{\"a\":{\"b\":[1]}}",
            vec![
                EditOperation::Push { path: ".a.b".into(), value: json!(2) },
                EditOperation::Set { path: ".a.c".into(), value: json!("x") },
                EditOperation::Unset { path: ".a.b[0]".into() },
            ],
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed, json!({"a": {"b": [2], "c": "x"}}));
        assert!(run("{}", vec![EditOperation::Set { path: ".a.b".into(), value: json!(1) }]).is_err());
        assert!(run("nope", vec![EditOperation::Unset { path: ".a".into() }]).is_err());
    }

    #[test]
    fn parses_operation_payloads() {
        let ops = parse_edit_operations(&json!([{"op":"sub","pattern":"a"},{"op":"delete","range":"1"}])).unwrap();
        assert_eq!(ops[0], EditOperation::Sub { pattern: "a".into(), replacement: "".into() });
        assert!(parse_edit_operations(&json!([])).is_err());
        assert!(parse_edit_operations(&json!([{"op":"zap"}])).is_err());
    }
}
