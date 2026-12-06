//! Icon names per document type. Port of `server/src/documents/icons.ts`.
//!
//! Types come from the documents in the space, so an extension can introduce one
//! this map has never heard of, hence the generic fallback.

/// The name of an icon, as the UI's `IconName`.
pub type IconName = &'static str;

pub fn document_type_icon(document_type: Option<&str>) -> IconName {
    match document_type.unwrap_or("document") {
        "canvas" => "canvas",
        "csv" => "csv-file",
        "database" => "database",
        "document" => "document",
        "file" => "file",
        "markdown" => "markdown",
        "record" => "record",
        "repository" => "repository",
        "workflow" => "bolt",
        _ => "document",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_document() {
        assert_eq!(document_type_icon(None), "document");
        assert_eq!(document_type_icon(Some("workflow")), "bolt");
        assert_eq!(document_type_icon(Some("from-an-extension")), "document");
    }
}
