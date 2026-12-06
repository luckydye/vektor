//! Port of `server/src/documents/schema/render.ts`.
//!
//! Document tree -> HTML, driven by the same table as the parser. Output is
//! deliberately one top-level block per line: the line structure is part of the
//! stored format.

use super::element::{escape_html, escape_html_text, is_void_tag, parse_style, style_set, AttrsElement};
use super::specs::{
    attr_default, html_get, html_set, html_val, mark_spec, matches, node_spec, render_attr,
    render_spec, Attrs, DocMark, DocNode, HtmlAttrs, HtmlVal, RenderChild, RenderTree, Spec,
};
use serde_json::Value;
use std::collections::HashSet;

/// Serializes a whole document, one top-level block per line.
pub fn doc_to_html(doc: &DocNode) -> String {
    let blocks = match &doc.content {
        Some(blocks) if !blocks.is_empty() => blocks,
        _ => return String::new(),
    };
    let parts: Vec<String> = blocks.iter().map(node_to_html).collect();
    parts.join("\n")
}

/// Serializes a single node, marks included.
pub fn node_to_html(node: &DocNode) -> String {
    render_children(std::slice::from_ref(node))
}

fn defaults_of(spec: &Spec) -> Attrs {
    let mut attrs = Attrs::new();
    for attr in &spec.attrs {
        attrs.insert(attr.name.to_string(), attr_default(&attr.default));
    }
    attrs
}

/// `{ ...defaults, ...own }` with JS key-order semantics.
fn merged_attrs(spec: &Spec, own: &Option<Attrs>) -> Attrs {
    let mut attrs = defaults_of(spec);
    if let Some(own) = own {
        for (k, v) in own {
            attrs.insert(k.clone(), v.clone());
        }
    }
    attrs
}

fn render_node(node: &DocNode) -> String {
    let spec = match node_spec(&node.ty) {
        Some(spec) => spec,
        None => return String::new(),
    };
    let attrs = merged_attrs(spec, &node.attrs);
    let html = render_attrs(spec, &attrs);
    let tree = render_spec(spec, &attrs, &html, Some(node));
    let empty: Vec<DocNode> = Vec::new();
    let content = node.content.as_ref().unwrap_or(&empty);
    render_tree(&tree, content)
}

fn render_tree(tree: &RenderTree, content: &[DocNode]) -> String {
    let attributes = render_attribute_string(&tree.attrs);
    if is_void_tag(&tree.tag) {
        return format!("<{}{}>", tree.tag, attributes);
    }
    let mut inner = String::new();
    for child in &tree.children {
        inner.push_str(&render_child(child, content));
    }
    format!("<{}{}>{}</{}>", tree.tag, attributes, inner, tree.tag)
}

fn render_child(child: &RenderChild, content: &[DocNode]) -> String {
    match child {
        RenderChild::Hole => render_children(content),
        RenderChild::Text(text) => escape_html_text(text),
        RenderChild::Tree(tree) => render_tree(tree, content),
    }
}

// ---------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------

/// Renders a run of children, opening and closing mark elements the way
/// ProseMirror's `DOMSerializer` does: a mark shared by neighbouring nodes
/// stays open across them.
fn render_children(children: &[DocNode]) -> String {
    let mut out = String::new();
    let mut open: Vec<DocMark> = Vec::new();

    for child in children {
        let marks: Vec<DocMark> = child.marks.clone().unwrap_or_default();
        let mut shared = 0;
        while shared < open.len() && shared < marks.len() && same_mark(&open[shared], &marks[shared]) {
            shared += 1;
        }
        let mut i = open.len();
        while i > shared {
            i -= 1;
            out.push_str(&format!("</{}>", mark_tag(&open[i])));
        }
        for mark in marks.iter().skip(shared) {
            out.push_str(&mark_open_tag(mark));
        }
        open = marks;

        if child.ty == "text" {
            out.push_str(&escape_html_text(child.text.as_deref().unwrap_or("")));
        } else {
            out.push_str(&render_node(child));
        }
    }

    let mut i = open.len();
    while i > 0 {
        i -= 1;
        out.push_str(&format!("</{}>", mark_tag(&open[i])));
    }
    out
}

fn mark_tree(mark: &DocMark) -> Option<RenderTree> {
    let spec = mark_spec(&mark.ty)?;
    let attrs = merged_attrs(spec, &mark.attrs);
    let html = render_attrs(spec, &attrs);
    Some(render_spec(spec, &attrs, &html, None))
}

/// Whether a mark would still be recognised after a round trip through HTML.
/// A text style with no colour renders as a bare `<span>`, a comment anchor
/// without an id or a link without an href likewise; the normalizer drops them.
pub fn mark_survives_serialization(mark: &DocMark) -> bool {
    let spec = match mark_spec(&mark.ty) {
        Some(spec) if !spec.matchers.is_empty() => spec,
        _ => return true,
    };
    let tree = match mark_tree(mark) {
        Some(tree) => tree,
        None => return true,
    };
    let element = AttrsElement::new(&tree.tag, &tree.attrs);
    spec.matchers.iter().any(|matcher| matches(matcher, &element))
}

fn mark_open_tag(mark: &DocMark) -> String {
    match mark_tree(mark) {
        Some(tree) => format!("<{}{}>", tree.tag, render_attribute_string(&tree.attrs)),
        None => String::new(),
    }
}

fn mark_tag(mark: &DocMark) -> String {
    match mark_tree(mark) {
        Some(tree) => tree.tag,
        None => "span".to_string(),
    }
}

fn mark_attrs_json(mark: &DocMark) -> String {
    match &mark.attrs {
        Some(attrs) => serde_json::to_string(attrs).unwrap_or_default(),
        None => "{}".to_string(),
    }
}

fn same_mark(a: &DocMark, b: &DocMark) -> bool {
    a.ty == b.ty && mark_attrs_json(a) == mark_attrs_json(b)
}

// ---------------------------------------------------------------------------
// Attributes
// ---------------------------------------------------------------------------

/// Attribute values -> HTML attributes, in declaration order.
fn render_attrs(spec: &Spec, attrs: &Attrs) -> HtmlAttrs {
    let mut html: HtmlAttrs = Vec::new();
    let null = Value::Null;
    for attr in &spec.attrs {
        if !attr.rendered {
            continue;
        }
        let value = attrs.get(attr.name).unwrap_or(&null);
        let contribution = render_attr(attr, value);
        html = merge_html_attrs(&[&html, &contribution]);
    }
    html
}

fn val_is_blank(v: &HtmlVal) -> bool {
    match v {
        HtmlVal::Null => true,
        HtmlVal::Str(s) => s.is_empty(),
        HtmlVal::Num(_) => false,
    }
}

fn declaration_string(declarations: &[(String, String)]) -> String {
    let parts: Vec<String> = declarations.iter().map(|(p, v)| format!("{}: {}", p, v)).collect();
    parts.join("; ")
}

/// Merges attribute sets the way TipTap's `mergeAttributes` does: `class` and
/// `style` accumulate, everything else is replaced.
pub fn merge_html_attrs(sets: &[&HtmlAttrs]) -> HtmlAttrs {
    let mut merged: HtmlAttrs = Vec::new();
    for set in sets {
        for (name, value) in set.iter() {
            let existing = html_get(&merged, name).cloned();
            let existing_blank = match &existing {
                None => true,
                Some(v) => val_is_blank(v),
            };
            if existing_blank {
                html_set(&mut merged, name, value.clone());
            } else if name == "class" {
                let existing_text = existing.map(|v| v.to_js_string()).unwrap_or_default();
                let mut seen: HashSet<String> = HashSet::new();
                let mut classes: Vec<String> = Vec::new();
                for token in existing_text.split_whitespace() {
                    if seen.insert(token.to_string()) {
                        classes.push(token.to_string());
                    }
                }
                let add = match value {
                    HtmlVal::Null => String::new(),
                    other => other.to_js_string(),
                };
                for token in add.split_whitespace() {
                    if seen.insert(token.to_string()) {
                        classes.push(token.to_string());
                    }
                }
                html_set(&mut merged, name, HtmlVal::Str(classes.join(" ")));
            } else if name == "style" {
                let existing_text = existing.map(|v| v.to_js_string()).unwrap_or_default();
                let mut declarations = parse_style(&existing_text);
                let add = match value {
                    HtmlVal::Null => String::new(),
                    other => other.to_js_string(),
                };
                for (property, declaration) in parse_style(&add) {
                    style_set(&mut declarations, property, declaration);
                }
                html_set(&mut merged, name, HtmlVal::Str(declaration_string(&declarations)));
            } else {
                html_set(&mut merged, name, value.clone());
            }
        }
    }
    merged
}

fn render_attribute_string(attrs: &HtmlAttrs) -> String {
    let mut out = String::new();
    for (name, value) in attrs {
        if matches!(value, HtmlVal::Null) {
            continue;
        }
        if name == "style" {
            let declarations = parse_style(&value.to_js_string());
            if declarations.is_empty() {
                continue;
            }
            // A browser's style serializer terminates the last declaration too.
            out.push_str(&format!(
                " style=\"{}\"",
                escape_html(&format!("{};", declaration_string(&declarations)))
            ));
            continue;
        }
        out.push_str(&format!(" {}=\"{}\"", name, escape_html(&value.to_js_string())));
    }
    out
}

// Keep `html_val` linked for callers building trees from values.
#[allow(dead_code)]
fn _link(v: &Value) -> HtmlVal {
    html_val(v)
}
