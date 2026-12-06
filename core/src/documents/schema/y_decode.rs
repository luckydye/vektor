//! Port of `server/src/documents/schema/yDecode.ts`.
//!
//! `XmlFragment` -> document tree. A recursive walk with `XmlText` deltas
//! turned back into text nodes and their formatting attributes back into marks.
//! Nothing is normalized: this reads live room state.
//!
//! Fidelity risk: yrs decodes object values into hash maps, so the key order of
//! object-valued attributes (e.g. a spreadsheet `dataStyle`, custom block
//! `props`) is lost; keys are sorted alphabetically for determinism.

use crate::wire;
use super::specs::{add_mark, Attrs, DocMark, DocNode};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use yrs::types::text::YChange;
use yrs::types::xml::XmlOut;
use yrs::{Any, Doc, Out, ReadTxn, Text, Transact, Xml, XmlElementRef, XmlFragment, XmlTextRef};

/// yrs `Any` -> JSON value.
pub fn any_to_value(any: &Any) -> Value {
    match any {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(b) => Value::Bool(*b),
        Any::Number(n) => wire::number_value(*n),
        Any::BigInt(i) => Value::from(*i),
        Any::String(s) => Value::String(s.to_string()),
        Any::Buffer(_) => Value::Null,
        Any::Array(items) => Value::Array(items.iter().map(any_to_value).collect()),
        Any::Map(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Attrs::new();
            for key in keys {
                if let Some(v) = map.get(key) {
                    out.insert(key.clone(), any_to_value(v));
                }
            }
            Value::Object(out)
        }
    }
}

/// Reads the `default` fragment of a room document.
pub fn y_doc_to_doc(ydoc: &Doc) -> DocNode {
    let fragment = ydoc.get_or_insert_xml_fragment("default");
    let txn = ydoc.transact();
    let mut doc = DocNode::new("doc");
    doc.content = Some(fragment_to_nodes(&txn, &fragment));
    doc
}

pub fn fragment_to_nodes<T: ReadTxn, F: XmlFragment>(txn: &T, fragment: &F) -> Vec<DocNode> {
    let mut out: Vec<DocNode> = Vec::new();
    let len = fragment.len(txn);
    for index in 0..len {
        if let Some(child) = fragment.get(txn, index) {
            out.extend(y_type_to_nodes(txn, child));
        }
    }
    out
}

fn y_type_to_nodes<T: ReadTxn>(txn: &T, node: XmlOut) -> Vec<DocNode> {
    match node {
        XmlOut::Text(text) => text_to_nodes(txn, &text),
        XmlOut::Element(element) => vec![element_to_node(txn, &element)],
        // A bare fragment is flattened.
        XmlOut::Fragment(fragment) => fragment_to_nodes(txn, &fragment),
        #[allow(unreachable_patterns)]
        _ => Vec::new(),
    }
}

fn element_to_node<T: ReadTxn>(txn: &T, element: &XmlElementRef) -> DocNode {
    let mut node = DocNode::new(element.tag().as_ref());
    let mut entries: Vec<(String, Value)> = Vec::new();
    for (name, value) in element.attributes(txn) {
        if let Out::Any(any) = value {
            entries.push((name.to_string(), any_to_value(&any)));
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    if !entries.is_empty() {
        let mut attrs = Attrs::new();
        for (k, v) in entries {
            attrs.insert(k, v);
        }
        node.attrs = Some(attrs);
    }
    let content = fragment_to_nodes(txn, element);
    if !content.is_empty() {
        node.content = Some(content);
    }
    node
}

/// A mark key y-prosemirror hashed because the mark did not exclude itself.
fn hashed_mark_key() -> &'static Regex {
    crate::static_regex!(r"^(.*)--[A-Za-z0-9+/=]{8}$")
}

fn text_to_nodes<T: ReadTxn>(txn: &T, text: &XmlTextRef) -> Vec<DocNode> {
    let mut out: Vec<DocNode> = Vec::new();
    for diff in text.diff(txn, YChange::identity) {
        let content = match &diff.insert {
            Out::Any(Any::String(s)) => s.to_string(),
            _ => continue,
        };
        if content.is_empty() {
            continue;
        }
        let mut node = DocNode::text_node(&content);
        let marks = delta_marks(diff.attributes.as_deref());
        if !marks.is_empty() {
            node.marks = Some(marks);
        }
        out.push(node);
    }
    out
}

fn delta_marks(attributes: Option<&HashMap<Arc<str>, Any>>) -> Vec<DocMark> {
    let mut marks: Vec<DocMark> = Vec::new();
    let attributes = match attributes {
        Some(a) => a,
        None => return marks,
    };
    // Sorted so the result does not depend on hash order (add_mark re-sorts by rank).
    let mut keys: Vec<&Arc<str>> = attributes.keys().collect();
    keys.sort();
    for key in keys {
        let value = &attributes[key];
        let name = match hashed_mark_key().captures(key) {
            Some(caps) => caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_else(|| key.to_string()),
            None => key.to_string(),
        };
        let attrs = match any_to_value(value) {
            Value::Object(map) if !map.is_empty() => Some(map),
            _ => None,
        };
        marks = add_mark(&marks, DocMark { ty: name, attrs });
    }
    marks
}
