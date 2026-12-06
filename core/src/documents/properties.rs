//! Document property model: keys, stored values, patches and trigger specs.
//! Port of `server/src/documents/properties.ts`.
//!
//! Deviations from the TS, all driver/runtime artifacts:
//! * `DocumentProperties` is a `serde_json::Map` (insertion ordered, like a JS
//!   object, and the wire shape of `document.properties`).
//! * Property patches are `serde_json::Map<String, Value>` as well: `null` deletes,
//!   `{ "value": .., "type": .. }` is a wrapped value, anything else is a bare value.
//! * `InvalidDocumentPropertyPatchError` / `ReservedDocumentPropertyKeyError` are
//!   both `Error::Invalid`.
//! * Date parsing ([`crate::time::parse_iso_ms`]) understands ISO-8601 forms only; a date-time
//!   without an offset is read as UTC instead of local time.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{Error, Result};
use crate::wire;
use crate::time;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DocumentPropertyValue {
    Text(String),
    List(Vec<String>),
}

impl DocumentPropertyValue {
    pub fn to_json(&self) -> Value {
        match self {
            DocumentPropertyValue::Text(text) => Value::String(text.clone()),
            DocumentPropertyValue::List(items) => {
                Value::Array(items.iter().map(|item| Value::String(item.clone())).collect())
            }
        }
    }

    /// A string or an array of strings; anything else is not a property value.
    pub fn from_json(value: &Value) -> Option<DocumentPropertyValue> {
        match value {
            Value::String(text) => Some(DocumentPropertyValue::Text(text.clone())),
            Value::Array(items) => Some(DocumentPropertyValue::List(
                items.iter().map(wire::value_to_string).collect(),
            )),
            _ => None,
        }
    }
}

pub type DocumentProperties = Map<String, Value>;

/// A patch: key -> `null` (delete), bare value, or `{ value, type }`.
pub type DocumentPropertyPatch = Map<String, Value>;

#[derive(Debug, Clone, PartialEq)]
pub enum DocumentPropertyPatchOperation {
    Delete {
        key: String,
    },
    Update {
        key: String,
        value: DocumentPropertyValue,
        /// `None` is "type not named" (keeps the stored one); `Some(None)` clears it.
        property_type: Option<Option<String>>,
    },
}

impl DocumentPropertyPatchOperation {
    pub fn key(&self) -> &str {
        match self {
            DocumentPropertyPatchOperation::Delete { key } => key,
            DocumentPropertyPatchOperation::Update { key, .. } => key,
        }
    }
}

/// The identity two property keys are compared by.
///
/// Keys starting with `_` are internal and keep their exact spelling.
pub fn canonical_property_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.starts_with('_') {
        trimmed.to_owned()
    } else {
        trimmed.to_lowercase()
    }
}

/// Keys the app itself reads by a fixed spelling.
pub const APP_OWNED_PROPERTY_KEYS: [&str; 8] = [
    "title",
    "category",
    "collection",
    "layout",
    "gridtype",
    "headerImage",
    "pinned",
    "pinnedOrder",
];

/// The key a write stores a property under: an app-owned key folds onto its
/// fixed spelling, a user key keeps the spelling of the write that named it.
pub fn stored_property_key(key: &str) -> String {
    let trimmed = key.trim();
    let canonical = canonical_property_key(trimmed);
    for owned in APP_OWNED_PROPERTY_KEYS {
        if canonical_property_key(owned) == canonical {
            return owned.to_owned();
        }
    }
    trimmed.to_owned()
}

pub const DOCUMENT_TYPE_FILTER_KEY: &str = "_type";
pub const DATE_FILTER_KEY: &str = "_date";

pub const HIDDEN_DOCUMENT_PROPERTY_KEYS: [&str; 8] = [
    "title",
    "category",
    "layout",
    "gridtype",
    "parentid",
    "headerimage",
    "pinned",
    "pinnedorder",
];

pub fn is_hidden_document_property_key(key: &str) -> bool {
    HIDDEN_DOCUMENT_PROPERTY_KEYS.contains(&key.to_lowercase().as_str()) || key.starts_with('_')
}

/// Property keys a document may never be given (exact spelling).
pub const RESERVED_DOCUMENT_PROPERTY_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

pub fn is_reserved_document_property_key(key: &str) -> bool {
    RESERVED_DOCUMENT_PROPERTY_KEYS.contains(&key)
}

/// Guard every property *write* (not deletes).
pub fn assert_writable_document_property_key(key: &str) -> Result<()> {
    if is_reserved_document_property_key(key) {
        return Err(Error::invalid(format!(
            "Property key \"{key}\" is reserved and cannot be used"
        )));
    }
    Ok(())
}

pub fn parse_stored_property_value(value: &str) -> DocumentPropertyValue {
    // Only an array is unpacked, so anything else skips the parse.
    if !value.starts_with('[') {
        return DocumentPropertyValue::Text(value.to_owned());
    }
    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(value) {
        return DocumentPropertyValue::List(items.iter().map(wire::value_to_string).collect());
    }
    DocumentPropertyValue::Text(value.to_owned())
}

/// Serialize a bare patch value for storage: arrays as a JSON array of strings,
/// `null` as the empty string, everything else as its string form.
pub fn serialize_property_value(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let strings: Vec<String> = items.iter().map(wire::value_to_string).collect();
            serde_json::to_string(&strings).unwrap_or_else(|_| "[]".to_owned())
        }
        Value::Null => String::new(),
        other => wire::value_to_string(other),
    }
}

/// Validate and normalize a complete property patch before persistence starts.
/// Reserved keys remain deletable so old poisoned rows can be cleaned up.
pub fn normalize_document_property_patch(
    patch: &DocumentPropertyPatch,
) -> Result<Vec<DocumentPropertyPatchOperation>> {
    let mut operations: Vec<DocumentPropertyPatchOperation> = Vec::new();

    for (raw_key, patch_value) in patch.iter() {
        let key = stored_property_key(raw_key);
        if key.is_empty() {
            return Err(Error::invalid(
                "Property key is required and must be a non-empty string",
            ));
        }

        if patch_value.is_null() {
            operations.push(DocumentPropertyPatchOperation::Delete { key });
            continue;
        }
        assert_writable_document_property_key(&key)?;

        let mut raw_value: Value = patch_value.clone();
        let mut property_type: Option<Option<String>> = None;
        if let Value::Object(wrapped) = patch_value {
            let Some(inner) = wrapped.get("value") else {
                return Err(Error::invalid(format!(
                    "Property \"{key}\" object payload must include \"value\""
                )));
            };
            raw_value = inner.clone();
            property_type = match wrapped.get("type") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(Value::String(text)) => Some(Some(text.clone())),
                Some(_) => {
                    return Err(Error::invalid(format!(
                        "Property \"{key}\" type must be a string, null, or undefined"
                    )))
                }
            };
        }

        let is_trigger = matches!(&property_type, Some(Some(t)) if t == TRIGGER_PROPERTY_TYPE);
        let value = if is_trigger {
            DocumentPropertyValue::Text(serialize_trigger_value(&key, &raw_value)?)
        } else if let Value::Array(items) = &raw_value {
            DocumentPropertyValue::List(
                items.iter().filter(|item| !item.is_null()).map(wire::value_to_string).collect(),
            )
        } else {
            DocumentPropertyValue::Text(wire::value_to_string(&raw_value))
        };

        // A stored date is read back by serializers that construct a date from
        // it, so an unparseable one is a persistent failure for every consumer.
        if matches!(&property_type, Some(Some(t)) if t == "date") {
            let items: Vec<&String> = match &value {
                DocumentPropertyValue::Text(text) => vec![text],
                DocumentPropertyValue::List(items) => items.iter().collect(),
            };
            for item in items {
                if !item.is_empty() && time::parse_iso_ms(item).is_none() {
                    return Err(Error::invalid(format!(
                        "Property \"{key}\" is not a valid date"
                    )));
                }
            }
        }

        operations.push(DocumentPropertyPatchOperation::Update { key, value, property_type });
    }

    // Last write wins per canonical key; the first occurrence keeps its position.
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut deduped: Vec<DocumentPropertyPatchOperation> = Vec::new();
    for operation in operations {
        let canonical = canonical_property_key(operation.key());
        match positions.get(&canonical) {
            Some(index) => deduped[*index] = operation,
            None => {
                positions.insert(canonical, deduped.len());
                deduped.push(operation);
            }
        }
    }
    Ok(deduped)
}

/// The property type of a trigger: a stored JSON [`TriggerSpec`] that starts a
/// workflow once its time has come. An empty value is a trigger not yet armed.
pub const TRIGGER_PROPERTY_TYPE: &str = "trigger";

#[derive(Debug, Clone, PartialEq)]
pub enum TriggerWhen {
    /// A fixed instant, as the date string it was written with.
    At(String),
    /// Follows a date property of the same document.
    From { from: String, offset_minutes: f64 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct TriggerSpec {
    pub workflow: String,
    pub when: TriggerWhen,
}

impl TriggerSpec {
    /// The spec as the JSON object that is stored (`{workflow, at}` or
    /// `{workflow, from, offsetMinutes}`).
    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("workflow".to_owned(), Value::String(self.workflow.clone()));
        match &self.when {
            TriggerWhen::At(at) => {
                object.insert("at".to_owned(), Value::String(at.clone()));
            }
            TriggerWhen::From { from, offset_minutes } => {
                object.insert("from".to_owned(), Value::String(from.clone()));
                object.insert("offsetMinutes".to_owned(), crate::wire::number_value(*offset_minutes));
            }
        }
        Value::Object(object)
    }
}

pub fn parse_trigger_spec(key: &str, value: &DocumentPropertyValue) -> Result<TriggerSpec> {
    let invalid = |reason: &str| Error::invalid(format!("Trigger \"{key}\" {reason}"));
    let DocumentPropertyValue::Text(text) = value else {
        return Err(invalid("must be a single JSON object"));
    };

    let parsed: Value = match serde_json::from_str(text) {
        Ok(parsed) => parsed,
        Err(_) => return Err(invalid("is not valid JSON")),
    };
    let Value::Object(object) = parsed else {
        return Err(invalid("must be a JSON object"));
    };

    let workflow = match object.get("workflow") {
        Some(Value::String(workflow)) if !workflow.is_empty() => workflow.clone(),
        _ => return Err(invalid("needs a \"workflow\" document id")),
    };
    let at = object.get("at");
    let from = object.get("from");
    if at.is_none() == from.is_none() {
        return Err(invalid("needs exactly one of \"at\" or \"from\""));
    }
    if let Some(at) = at {
        return match at {
            Value::String(at) if time::parse_iso_ms(at).is_some() => {
                Ok(TriggerSpec { workflow, when: TriggerWhen::At(at.clone()) })
            }
            _ => Err(invalid("\"at\" is not a valid date")),
        };
    }
    let from = match from {
        Some(Value::String(from)) if !from.trim().is_empty() => from.clone(),
        _ => return Err(invalid("\"from\" must name a date property")),
    };
    let offset_minutes = match object.get("offsetMinutes") {
        None => 0.0,
        Some(Value::Number(number)) => match number.as_f64() {
            Some(float) if float.is_finite() => float,
            _ => return Err(invalid("\"offsetMinutes\" must be a number")),
        },
        Some(_) => return Err(invalid("\"offsetMinutes\" must be a number")),
    };
    Ok(TriggerSpec {
        workflow,
        when: TriggerWhen::From { from: stored_property_key(&from), offset_minutes },
    })
}

/// Store a trigger's value, given as a spec object or its JSON; refuses a malformed spec.
pub fn serialize_trigger_value(key: &str, value: &Value) -> Result<String> {
    let stored = match value {
        Value::Object(_) | Value::Array(_) => serde_json::to_string(value)?,
        other => serialize_property_value(other),
    };
    if !stored.is_empty() {
        parse_trigger_spec(key, &DocumentPropertyValue::Text(stored.clone()))?;
    }
    Ok(stored)
}

/// One value out of a document's properties: the exact key, else any key with the
/// same canonical form.
pub fn read_document_property(
    properties: &DocumentProperties,
    key: &str,
) -> Option<DocumentPropertyValue> {
    read_document_property_json(properties, key).and_then(DocumentPropertyValue::from_json)
}

/// [`read_document_property`] as the JSON value it is held as.
pub fn read_document_property_json<'a>(
    properties: &'a DocumentProperties,
    key: &str,
) -> Option<&'a Value> {
    if let Some(value) = properties.get(key) {
        return Some(value);
    }
    let canonical = canonical_property_key(key);
    properties
        .iter()
        .find(|(own_key, _)| canonical_property_key(own_key) == canonical)
        .map(|(_, value)| value)
}

/// Build a document's properties from its stored `(key, value)` rows. Later rows win.
pub fn to_document_properties<'a>(
    rows: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> DocumentProperties {
    let mut properties = DocumentProperties::new();
    for (key, value) in rows {
        properties.insert(key.to_owned(), parse_stored_property_value(value).to_json());
    }
    properties
}

/// [`to_document_properties`] for many documents, from `(document_id, key, value)` rows.
pub fn to_document_properties_by_document<'a>(
    rows: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
) -> HashMap<String, DocumentProperties> {
    let mut by_document: HashMap<String, DocumentProperties> = HashMap::new();
    for (document_id, key, value) in rows {
        by_document
            .entry(document_id.to_owned())
            .or_default()
            .insert(key.to_owned(), parse_stored_property_value(value).to_json());
    }
    by_document
}

pub fn property_value_to_text(value: &DocumentPropertyValue) -> String {
    match value {
        DocumentPropertyValue::Text(text) => text.clone(),
        DocumentPropertyValue::List(items) => items.join(", "),
    }
}

/// The text of a value as stored in a `property` row.
pub fn stored_value_to_text(value: &str) -> String {
    property_value_to_text(&parse_stored_property_value(value))
}

/// The text of a property held as JSON: lists joined by `", "`, `null` empty.
pub fn json_property_text(value: &Value) -> String {
    match DocumentPropertyValue::from_json(value) {
        Some(value) => property_value_to_text(&value),
        None if value.is_null() => String::new(),
        None => wire::value_to_string(value),
    }
}

pub fn property_value_to_scalar(value: Option<&DocumentPropertyValue>) -> Option<String> {
    match value {
        None => None,
        Some(DocumentPropertyValue::List(items)) => items.first().cloned(),
        Some(DocumentPropertyValue::Text(text)) => Some(text.clone()),
    }
}

pub fn optional_property_value_to_text(value: Option<&DocumentPropertyValue>) -> Option<String> {
    match value {
        None => None,
        Some(DocumentPropertyValue::Text(text)) if text.is_empty() => None,
        Some(other) => Some(property_value_to_text(other)),
    }
}

pub fn property_value_includes(value: Option<&DocumentPropertyValue>, expected: &str) -> bool {
    match value {
        None => false,
        Some(DocumentPropertyValue::Text(text)) => !text.is_empty() && text == expected,
        Some(DocumentPropertyValue::List(items)) => items.iter().any(|item| item == expected),
    }
}

// ---------------------------------------------------------------------------
// Property shapes used by the property UI
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PropertyType {
    Text,
    Select,
    MultiSelect,
    Date,
    User,
    Document,
    Trigger,
}

/// A single property on a document, as edited in the property UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Property {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub property_type: PropertyType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<DocumentPropertyValue>,
}

/// A property key known space-wide. Its values are listed per key on demand.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SpaceProperty {
    pub name: String,
    #[serde(rename = "type")]
    pub property_type: Option<String>,
}

/// One stored spelling of a property key, with how many rows use it.
#[derive(Debug, Clone)]
pub struct StoredPropertyKeyRow {
    pub key: String,
    pub property_type: Option<String>,
    pub count: i64,
}

/// Fold stored key spellings into one entry per canonical key, named by the
/// spelling most rows use.
pub fn aggregate_stored_properties(rows: &[StoredPropertyKeyRow]) -> Vec<SpaceProperty> {
    struct Entry {
        spellings: Vec<(String, i64)>,
        property_type: Option<String>,
    }
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Entry> = HashMap::new();

    for row in rows {
        let canonical = canonical_property_key(&row.key);
        let row_type = row.property_type.clone().filter(|t| !t.is_empty());
        let entry = by_key.entry(canonical.clone()).or_insert_with(|| {
            order.push(canonical.clone());
            Entry { spellings: Vec::new(), property_type: row_type.clone() }
        });
        match entry.spellings.iter_mut().find(|(spelling, _)| *spelling == row.key) {
            Some((_, count)) => *count += row.count,
            None => entry.spellings.push((row.key.clone(), row.count)),
        }
        if row_type.is_some() && entry.property_type.is_none() {
            entry.property_type = row_type;
        }
    }

    order
        .into_iter()
        .filter_map(|canonical| by_key.remove(&canonical))
        .map(|mut entry| {
            entry.spellings.sort_by(|(a_name, a_count), (b_name, b_count)| {
                b_count.cmp(a_count).then_with(|| locale_compare(a_name, b_name))
            });
            SpaceProperty {
                name: entry.spellings.first().map(|(name, _)| name.clone()).unwrap_or_default(),
                property_type: entry.property_type,
            }
        })
        .collect()
}

use crate::wire::locale_compare;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_keys() {
        assert_eq!(canonical_property_key("  Status "), "status");
        assert_eq!(canonical_property_key(" _Schema"), "_Schema");
        assert_eq!(stored_property_key("TITLE"), "title");
        assert_eq!(stored_property_key("headerimage"), "headerImage");
        assert_eq!(stored_property_key(" Foo "), "Foo");
    }

    #[test]
    fn stored_values() {
        assert_eq!(
            parse_stored_property_value("[\"a\",\"b\"]"),
            DocumentPropertyValue::List(vec!["a".into(), "b".into()])
        );
        assert_eq!(
            parse_stored_property_value("[not json"),
            DocumentPropertyValue::Text("[not json".into())
        );
        assert_eq!(serialize_property_value(&json!(["a", 1, true])), "[\"a\",\"1\",\"true\"]");
        assert_eq!(serialize_property_value(&Value::Null), "");
        assert_eq!(serialize_property_value(&json!(3)), "3");
    }

    #[test]
    fn patch_normalization() {
        let patch = json!({"Title": "x", "title": null, "n": {"value": 5, "type": "text"}});
        let ops = normalize_document_property_patch(patch.as_object().unwrap()).unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(ops[0], DocumentPropertyPatchOperation::Delete { key: "title".into() });
        assert!(normalize_document_property_patch(json!({"__proto__": "x"}).as_object().unwrap()).is_err());
        assert!(normalize_document_property_patch(
            json!({"d": {"value": "nope", "type": "date"}}).as_object().unwrap()
        )
        .is_err());
    }

    #[test]
    fn trigger_specs() {
        let at = DocumentPropertyValue::Text("{\"workflow\":\"w\",\"at\":\"2030-01-01T00:00:00Z\"}".into());
        assert!(parse_trigger_spec("t", &at).is_ok());
        let both = DocumentPropertyValue::Text("{\"workflow\":\"w\",\"at\":\"2030-01-01\",\"from\":\"d\"}".into());
        assert!(parse_trigger_spec("t", &both).is_err());
        let from = DocumentPropertyValue::Text("{\"workflow\":\"w\",\"from\":\"Due\",\"offsetMinutes\":-5}".into());
        let spec = parse_trigger_spec("t", &from).unwrap();
        assert_eq!(spec.when, TriggerWhen::From { from: "Due".into(), offset_minutes: -5.0 });
    }

    #[test]
    fn aggregates_spellings() {
        let rows = vec![
            StoredPropertyKeyRow { key: "Status".into(), property_type: None, count: 1 },
            StoredPropertyKeyRow { key: "status".into(), property_type: Some("select".into()), count: 3 },
        ];
        let out = aggregate_stored_properties(&rows);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "status");
        assert_eq!(out[0].property_type.as_deref(), Some("select"));
    }
}
