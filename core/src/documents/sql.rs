pub const NON_ARCHIVED_DOCUMENT_CONDITION: &str = "CAST(document.archived AS INTEGER) = 0";

pub const ARCHIVED_DOCUMENT_CONDITION: &str = "document.archived = 1";

pub fn non_archived_column_condition(column: &str) -> String {
    format!("CAST({column} AS INTEGER) = 0")
}

pub const DOCUMENT_TYPE_SQL: &str = "lower(coalesce(nullif(d.type, ''), 'document'))";

pub const DOCUMENT_TYPE_UNALIASED_SQL: &str =
    "lower(coalesce(nullif(document.type, ''), 'document'))";

pub const STORED_ARRAY_SQL: &str =
    "(p.value LIKE '[%' AND json_valid(p.value) AND json_type(p.value) = 'array')";
