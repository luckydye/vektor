use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::git::RefUpdate;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpaceChange {
    Category {
        action: CategoryAction,
        data: Map<String, Value>,
    },
    /// Every committed write to a document; `content` says whether its content changed.
    #[serde(rename_all = "camelCase")]
    Document {
        document_id: String,
        action: DocumentAction,
        content: bool,
    },
    #[serde(rename_all = "camelCase")]
    DocumentProperties {
        document_id: String,
        affects_tree: bool,
        data: Map<String, Value>,
    },
    Extensions,
    #[serde(rename_all = "camelCase")]
    Audit { event: String, document_id: String },
    Wake,
    #[serde(rename_all = "camelCase")]
    SearchRefresh { document_id: String },
    #[serde(rename_all = "camelCase")]
    Series {
        name: String,
        document_id: Option<String>,
        latest_ts: i64,
        count: usize,
        points: Vec<Value>,
    },
    #[serde(rename_all = "camelCase")]
    GitRefs { document_id: String, refs: Vec<RefUpdate> },
    /// An upload is gone; whoever derived files from it drops them.
    FileDeleted { path: String },
    Reloaded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentAction {
    Created,
    Updated,
    Deleted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CategoryAction {
    Created,
    Updated,
    Deleted,
    Reordered,
}
