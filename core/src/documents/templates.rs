use serde::{Deserialize, Serialize};

pub const TEMPLATE_PROPERTY_KEY: &str = "_template";

pub const TEMPLATE_PROPERTY_VALUE: &str = "true";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentTemplate {
    pub id: String,
    pub title: String,
    pub description: String,
    pub content: String,
}
