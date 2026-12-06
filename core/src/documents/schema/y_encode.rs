use super::specs::{default_attrs, mark_spec, Attrs, DocMark, DocNode};
use crate::documents::yjs_seed::with_pinned_yjs_seed;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use yrs::types::Delta;
use yrs::{
    Any, Doc, In, Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlFragment,
    XmlFragmentRef, XmlTextPrelim,
};

pub fn value_to_any(value: &Value) -> Any {
    match value {
        Value::Null => Any::Null,
        Value::Bool(b) => Any::Bool(*b),
        Value::Number(n) => Any::Number(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => Any::String(Arc::from(s.as_str())),
        Value::Array(items) => {
            let converted: Vec<Any> = items.iter().map(value_to_any).collect();
            Any::Array(Arc::from(converted))
        }
        Value::Object(map) => {
            let mut converted: HashMap<String, Any> = HashMap::new();
            for (k, v) in map {
                converted.insert(k.clone(), value_to_any(v));
            }
            Any::Map(Arc::new(converted))
        }
    }
}

pub fn doc_to_y_doc(doc: &DocNode) -> Doc {
    let (ydoc, _) = with_pinned_yjs_seed(|ydoc: &Doc| {
        let fragment = ydoc.get_or_insert_xml_fragment("default");
        let mut txn = ydoc.transact_mut();
        apply_doc_to_fragment(&mut txn, &fragment, doc);
    });
    ydoc
}

pub fn apply_doc_to_fragment(txn: &mut TransactionMut, fragment: &XmlFragmentRef, doc: &DocNode) {
    let len = fragment.len(&*txn);
    if len > 0 {
        fragment.remove_range(txn, 0, len);
    }
    let empty: Vec<DocNode> = Vec::new();
    let nodes = doc.content.as_ref().unwrap_or(&empty);
    insert_nodes(txn, fragment, nodes);
}

fn insert_nodes<P: XmlFragment>(txn: &mut TransactionMut, parent: &P, nodes: &[DocNode]) {
    let mut i = 0;
    while i < nodes.len() {
        let node = &nodes[i];
        if node.ty != "text" {
            insert_element(txn, parent, node);
            i += 1;
            continue;
        }
        let start = i;
        while i < nodes.len() && nodes[i].ty == "text" {
            i += 1;
        }
        insert_text_run(txn, parent, &nodes[start..i]);
    }
}

fn insert_element<P: XmlFragment>(txn: &mut TransactionMut, parent: &P, node: &DocNode) {
    let index = parent.len(&*txn);
    let element = parent.insert(txn, index, XmlElementPrelim::empty(node.ty.as_str()));
    if let Some(attrs) = &node.attrs {
        for (name, value) in attrs {
            if value.is_null() {
                continue;
            }
            element.insert_attribute(txn, name.as_str(), value_to_any(value));
        }
    }
    if let Some(children) = &node.content {
        insert_nodes(txn, &element, children);
    }
}

fn insert_text_run<P: XmlFragment>(txn: &mut TransactionMut, parent: &P, nodes: &[DocNode]) {
    let index = parent.len(&*txn);
    let text = parent.insert(txn, index, XmlTextPrelim::new(""));
    let mut delta: Vec<Delta<In>> = Vec::new();
    for node in nodes {
        let content = node.text.clone().unwrap_or_default();
        if content.is_empty() {
            continue;
        }
        let attributes = mark_attributes(&node.marks);
        let attrs = if attributes.is_empty() { None } else { Some(Box::new(attributes)) };
        delta.push(Delta::Inserted(In::Any(Any::String(Arc::from(content.as_str()))), attrs));
    }
    text.apply_delta(txn, delta);
}

fn mark_attributes(marks: &Option<Vec<DocMark>>) -> HashMap<Arc<str>, Any> {
    let mut attributes: HashMap<Arc<str>, Any> = HashMap::new();
    for mark in marks.iter().flatten() {
        let mut attrs: Attrs = match mark_spec(&mark.ty) {
            Some(spec) => default_attrs(spec),
            None => Attrs::new(),
        };
        if let Some(own) = &mark.attrs {
            for (k, v) in own {
                attrs.insert(k.clone(), v.clone());
            }
        }
        attributes.insert(Arc::from(mark.ty.as_str()), value_to_any(&Value::Object(attrs)));
    }
    attributes
}
