//! Document templates. Port of `server/src/documents/templates.ts`.

use serde::{Deserialize, Serialize};

/// Property that marks a document as a reusable template. The leading
/// underscore keeps it out of the property UI (see `is_hidden_document_property_key`).
pub const TEMPLATE_PROPERTY_KEY: &str = "_template";

/// Value stored under the marker. A property filter without a value means "has
/// a non-empty value for this key", so the marker cannot be stored as "".
pub const TEMPLATE_PROPERTY_VALUE: &str = "true";

/// A template as the new-document picker offers it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentTemplate {
    pub id: String,
    pub title: String,
    /// First line of the template body, shown beneath the title.
    pub description: String,
    /// The template body, inserted into the document the user is writing.
    pub content: String,
}
