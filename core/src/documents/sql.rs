//! SQL fragments about what a document row is, shared by every query that lists
//! documents. Port of `server/src/db/space/documentSql.ts`. A leaf module.

/// A live document. The `CAST` is the expression the `document_live_*` partial
/// indexes are built on; queries must repeat it exactly to use them.
pub const NON_ARCHIVED_DOCUMENT_CONDITION: &str = "CAST(document.archived AS INTEGER) = 0";

/// An archived document.
pub const ARCHIVED_DOCUMENT_CONDITION: &str = "document.archived = 1";

/// The same, for a document column that is not `document.archived` (an alias).
pub fn non_archived_column_condition(column: &str) -> String {
    format!("CAST({column} AS INTEGER) = 0")
}

/// A document's type as filters see it: no type is a plain document, compared
/// lower-cased. The `document_live_type_updated_idx` index is built on this
/// expression, over a document aliased `d`.
pub const DOCUMENT_TYPE_SQL: &str = "lower(coalesce(nullif(d.type, ''), 'document'))";

/// Whether a stored property value is a JSON array of strings, as opposed to
/// plain text that merely starts with `[`. For a property aliased `p`.
pub const STORED_ARRAY_SQL: &str =
    "(p.value LIKE '[%' AND json_valid(p.value) AND json_type(p.value) = 'array')";
