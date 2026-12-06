//! Port of `server/src/documents/schema/parse.ts`.
//!
//! HTML -> document tree: walks the parsed tree, matches each element against
//! the spec table and hands the result to `normalize_document`, which enforces
//! the content model.

use crate::wire;
use super::element::{
    decode_html_entities, parse_html, reconstruct_node, HtmlNode, HtmlTag, TagElement,
};
use super::normalize::normalize_document;
use super::specs::{
    add_mark, attr_default, is_content_container_tag, is_html_block_tag, is_ignored_tag,
    matcher_attrs, matchers, matches, parse_attr, style_matchers, Attrs, DocMark, DocNode, Matcher,
    Spec, SpecElement, SpecKind,
};
use serde_json::Value;

#[derive(Clone)]
struct ParseContext {
    /// Marks inherited from enclosing mark elements, ordered by mark rank.
    marks: Vec<DocMark>,
    /// An ancestor is a content container, so an element the schema has no node
    /// for is nested content rather than a root-level block to capture verbatim.
    contained: bool,
    /// The enclosing node takes inline content, so whitespace is significant.
    inline: bool,
}

/// Parses document HTML into a normalized document tree.
pub fn html_to_doc(html: &str) -> DocNode {
    let mut content: Vec<DocNode> = Vec::new();
    let nodes = parse_html(html);
    parse_into(
        &mut content,
        &nodes,
        &ParseContext { marks: Vec::new(), contained: false, inline: false },
    );
    let mut doc = DocNode::new("doc");
    doc.content = Some(content);
    normalize_document(&doc)
}

/// The document a source file is: one code block holding the whole text.
pub fn code_to_doc(code: &str, language: &str) -> DocNode {
    let mut attrs = Attrs::new();
    attrs.insert("language".to_string(), Value::String(language.to_string()));
    let mut block = DocNode::new("codeBlock");
    block.attrs = Some(attrs);
    if !code.is_empty() {
        block.content = Some(vec![DocNode::text_node(code)]);
    }
    let mut doc = DocNode::new("doc");
    doc.content = Some(vec![block]);
    doc
}

fn parse_into(out: &mut Vec<DocNode>, nodes: &[HtmlNode], ctx: &ParseContext) {
    for node in nodes {
        match node {
            HtmlNode::Text(text) => append_text(out, &text.value, ctx),
            HtmlNode::Tag(tag) => parse_tag(out, tag, ctx),
        }
    }
}

fn body_of(tag: &HtmlTag) -> &[HtmlNode] {
    match &tag.body {
        Some(body) => body.as_slice(),
        None => &[],
    }
}

fn parse_tag(out: &mut Vec<DocNode>, tag: &HtmlTag, ctx: &ParseContext) {
    let name = tag.name.to_lowercase();
    // `!--` / `!doctype`: comments and declarations are not content.
    if name.starts_with('!') {
        return;
    }

    let el = TagElement::new(tag);
    for resolved in matchers() {
        if !matches(resolved.matcher, &el) {
            continue;
        }
        let spec = resolved.spec;
        if spec.kind == SpecKind::Mark {
            let attrs = read_attrs(spec, resolved.matcher, &el);
            let mark = DocMark { ty: spec.name.to_string(), attrs };
            let next = ParseContext {
                marks: add_mark(&ctx.marks, mark),
                contained: ctx.contained || is_container(&el),
                inline: ctx.inline,
            };
            parse_into(out, body_of(tag), &next);
        } else {
            out.push(build_node(spec, resolved.matcher, &el, tag, ctx));
        }
        return;
    }

    // Nothing in the schema claims this element.
    if is_html_block_tag(&name) && !ctx.contained {
        let mut props = serde_json::Map::new();
        props.insert(
            "html".to_string(),
            Value::String(reconstruct_node(&HtmlNode::Tag(tag.clone()))),
        );
        let mut attrs = Attrs::new();
        attrs.insert("blockType".to_string(), Value::String("html".to_string()));
        attrs.insert("props".to_string(), Value::Object(props));
        let mut block = DocNode::new("customBlock");
        block.attrs = Some(attrs);
        out.push(block);
        return;
    }
    if is_ignored_tag(&name) {
        return;
    }

    // Descend: the element itself is dropped, its content is not. Inline styles
    // that stand for a mark still apply.
    let mut marks = ctx.marks.clone();
    for (spec, style) in style_matchers() {
        if el.style(style.property) == style.value {
            marks = add_mark(&marks, DocMark { ty: spec.name.to_string(), attrs: None });
        }
    }
    let next = ParseContext {
        marks,
        contained: ctx.contained || is_container(&el),
        inline: ctx.inline,
    };
    parse_into(out, body_of(tag), &next);
}

fn is_container(el: &dyn SpecElement) -> bool {
    is_content_container_tag(&el.tag()) || el.attr("data-type").is_some()
}

fn build_node(
    spec: &Spec,
    matcher: &Matcher,
    el: &dyn SpecElement,
    tag: &HtmlTag,
    ctx: &ParseContext,
) -> DocNode {
    let mut node = DocNode::new(spec.name);
    node.attrs = read_attrs(spec, matcher, el);

    if spec.verbatim {
        let text = verbatim_text(tag);
        if !text.is_empty() {
            node.content = Some(vec![DocNode::text_node(&text)]);
        }
        return node;
    }
    let content_expr = match spec.content {
        Some(c) => c,
        None => return node,
    };

    let mut content: Vec<DocNode> = Vec::new();
    let next = ParseContext {
        marks: if spec.marks == Some("") { Vec::new() } else { ctx.marks.clone() },
        contained: ctx.contained || is_container(el),
        inline: content_expr == "inline*" || content_expr == "text*",
    };
    parse_into(&mut content, body_of(tag), &next);
    if !content.is_empty() {
        node.content = Some(content);
    }
    node
}

/// Attributes of a matched element: schema defaults, then whatever the matcher
/// derived from the tag itself, then the per-attribute readers. An absent
/// reading leaves the earlier value standing.
fn read_attrs(spec: &Spec, matcher: &Matcher, el: &dyn SpecElement) -> Option<Attrs> {
    if spec.attrs.is_empty() {
        return matcher_attrs(matcher, el);
    }
    let mut attrs = Attrs::new();
    for attr in &spec.attrs {
        attrs.insert(attr.name.to_string(), attr_default(&attr.default));
    }
    if let Some(derived) = matcher_attrs(matcher, el) {
        for (k, v) in derived {
            attrs.insert(k, v);
        }
    }
    for attr in &spec.attrs {
        if let Some(value) = parse_attr(attr, el) {
            attrs.insert(attr.name.to_string(), value);
        }
    }
    Some(attrs)
}

/// The literal text of a `<pre>`, whitespace and all. A newline immediately
/// after the `<pre>` is dropped, as an HTML parser does.
fn verbatim_text(tag: &HtmlTag) -> String {
    let body = body_of(tag);
    let text = collect_text(body);
    let leading_newline = match body.first() {
        Some(HtmlNode::Text(t)) => t.value.starts_with('\n'),
        _ => false,
    };
    if leading_newline {
        text.strip_prefix('\n').unwrap_or(&text).to_string()
    } else {
        text
    }
}

fn collect_text(nodes: &[HtmlNode]) -> String {
    let mut out = String::new();
    for node in nodes {
        match node {
            HtmlNode::Text(t) => out.push_str(&decode_html_entities(&t.value)),
            HtmlNode::Tag(tag) => out.push_str(&collect_text(body_of(tag))),
        }
    }
    out
}

/// A run of pure whitespace between blocks is markup formatting, not content.
fn append_text(out: &mut Vec<DocNode>, raw: &str, ctx: &ParseContext) {
    let text = decode_html_entities(raw);
    if text.is_empty() {
        return;
    }
    if wire::trim(&text).is_empty() && !ctx.inline {
        return;
    }
    let mut node = DocNode::text_node(&text);
    if !ctx.marks.is_empty() {
        node.marks = Some(ctx.marks.clone());
    }
    out.push(node);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::documents::schema::render::doc_to_html;
    use serde_json::json;

    fn j(doc: &DocNode) -> Value {
        doc.to_value()
    }

    #[test]
    fn wraps_bare_inline_content() {
        let doc = html_to_doc("hello <strong>world</strong>");
        assert_eq!(
            j(&doc),
            json!({"type":"doc","content":[{"type":"paragraph","attrs":{"indent":0,"textAlign":""},
              "content":[{"type":"text","text":"hello "},{"type":"text","marks":[{"type":"bold"}],"text":"world"}]}]})
        );
    }

    #[test]
    fn list_item_gets_leading_paragraph() {
        let doc = html_to_doc("<ul><li><h2>head</h2></li></ul>");
        let item = &doc.content.as_ref().unwrap()[0].content.as_ref().unwrap()[0];
        let kinds: Vec<&str> = item.content.as_ref().unwrap().iter().map(|c| c.ty.as_str()).collect();
        assert_eq!(kinds, vec!["paragraph", "heading"]);
    }

    #[test]
    fn stray_row_gets_a_table() {
        let doc = html_to_doc("<tr><td><p>x</p></td></tr>");
        let first = &doc.content.as_ref().unwrap()[0];
        assert_eq!(first.ty, "table");
        assert_eq!(first.content.as_ref().unwrap()[0].ty, "tableRow");
    }

    #[test]
    fn cell_spans_are_positive_integers() {
        let doc = html_to_doc(
            "<table><tr><td colspan=\"2\" rowspan=\"3\"><p>x</p></td><td colspan=\"0\"><p>y</p></td><td colspan=\"nope\"><p>z</p></td></tr></table>",
        );
        let row = &doc.content.as_ref().unwrap()[0].content.as_ref().unwrap()[0];
        let cells = row.content.as_ref().unwrap();
        let span = |i: usize, k: &str| cells[i].attrs.as_ref().unwrap()[k].clone();
        assert_eq!(span(0, "colspan"), json!(2));
        assert_eq!(span(0, "rowspan"), json!(3));
        assert_eq!(span(1, "colspan"), json!(1));
        assert_eq!(span(2, "colspan"), json!(1));
    }

    #[test]
    fn code_block_drops_marks() {
        let doc = html_to_doc("<pre><code><strong>bold</strong> plain</code></pre>");
        assert_eq!(
            j(&doc.content.as_ref().unwrap()[0])["content"],
            json!([{"type":"text","text":"bold plain"}])
        );
    }

    #[test]
    fn heading_level_is_coerced() {
        let mut attrs = Attrs::new();
        attrs.insert("level".to_string(), json!(9));
        let mut heading = DocNode::new("heading");
        heading.attrs = Some(attrs);
        heading.content = Some(Vec::new());
        let mut doc = DocNode::new("doc");
        doc.content = Some(vec![heading]);
        let again = html_to_doc(&doc_to_html(&doc));
        assert_eq!(again.content.unwrap()[0].attrs.as_ref().unwrap()["level"], json!(1));
    }

    #[test]
    fn empty_required_content_is_filled() {
        assert_eq!(
            j(&html_to_doc("")),
            json!({"type":"doc","content":[{"type":"paragraph","attrs":{"indent":0,"textAlign":""}}]})
        );
        assert_eq!(
            j(&html_to_doc("<ul></ul>").content.unwrap()[0]),
            json!({"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","attrs":{"indent":0,"textAlign":""}}]}]})
        );
    }

    #[test]
    fn unknown_markup_is_kept_verbatim() {
        let html = "<figure class=\"x\"><figcaption>c</figcaption></figure>";
        assert_eq!(
            j(&html_to_doc(html)),
            json!({"type":"doc","content":[{"type":"customBlock","attrs":{"blockType":"html","props":{"html":html}}}]})
        );
    }

    #[test]
    fn nested_unknown_markup_stays_in_place() {
        let doc = html_to_doc(
            "<ul data-type=\"taskList\"><li data-type=\"taskItem\"><div><p>a</p></div></li></ul>",
        );
        let item = &doc.content.as_ref().unwrap()[0].content.as_ref().unwrap()[0];
        let kinds: Vec<&str> = item.content.as_ref().unwrap().iter().map(|c| c.ty.as_str()).collect();
        assert_eq!(kinds, vec!["paragraph"]);
    }
}
