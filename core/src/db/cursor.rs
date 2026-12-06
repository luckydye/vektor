//! Keyset pagination cursor: base64url of `{"t":<timestamp>,"id":<id>}`.
//! The encoding is part of the wire format: clients hold these cursors.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Value};

use crate::db::{Condition, IntoValue};

/// Page size when a listing names none.
pub const DEFAULT_PAGE_LIMIT: usize = 50;

#[derive(Debug, Clone, PartialEq)]
pub enum CursorId {
    Text(String),
    Number(i64),
}

#[derive(Debug, Clone, PartialEq)]
pub struct SeekCursor {
    pub t: i64,
    pub id: CursorId,
}

pub fn encode_seek_cursor(t: i64, id: &CursorId) -> String {
    let id = match id {
        CursorId::Text(s) => json!(s),
        CursorId::Number(n) => json!(n),
    };
    URL_SAFE_NO_PAD.encode(json!({ "t": t, "id": id }).to_string())
}

/// `None` for anything malformed or whose id is not of `expect_number`'s type.
pub fn decode_seek_cursor(cursor: &str, expect_number: bool) -> Option<SeekCursor> {
    let bytes = URL_SAFE_NO_PAD.decode(cursor).ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let t = parsed.get("t")?.as_i64()?;
    let id = match (parsed.get("id")?, expect_number) {
        (Value::Number(n), true) => CursorId::Number(n.as_i64()?),
        (Value::String(s), false) => CursorId::Text(s.clone()),
        _ => return None,
    };
    Some(SeekCursor { t, id })
}

/// The rows after a keyset position in a newest-first listing:
/// `column < t OR (column = t AND id_column < id)`.
pub fn seek_before(column: &str, id_column: &str, t: i64, id: impl IntoValue) -> Condition {
    (
        format!("{column} < ? OR ({column} = ? AND {id_column} < ?)"),
        vec![t.into_value(), t.into_value(), id.into_value()],
    )
}

/// The first `limit` of `rows` (fetched as `limit + 1`) and, when there were
/// more, the cursor naming the last row kept.
pub fn split_page<T>(
    mut rows: Vec<T>,
    limit: usize,
    cursor_of: impl Fn(&T) -> String,
) -> (Vec<T>, Option<String>) {
    if rows.len() <= limit {
        return (rows, None);
    }
    rows.truncate(limit);
    let next = rows.last().map(cursor_of);
    (rows, next)
}
