//! Port of `server/src/documents/content.ts`, plus `sanitizeDocumentHtml` from
//! `server/src/utils/html.ts` (document policy and the SVG policy nested
//! `<svg>` subtrees switch to), which `prepareDocumentContent` depends on.
//!
//! TODO(cross): markdown conversion uses pulldown-cmark, not `marked`. Plain
//! markdown renders equivalently, but marked's custom task-list markup
//! (`<ul data-type="taskList">...`) and exact whitespace are NOT replicated.

use crate::wire;
use super::schema::element::{
    decode_html_entities, is_void_tag, parse_html, HtmlAttribute, HtmlNode, HtmlTag,
};
use crate::wire::{decode_uri_component, encode_uri_component};
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;

const MARKDOWN_TYPES: &[&str] = &["text/markdown", "text/x-markdown", "application/markdown", "application/x-markdown"];

pub fn get_document_type_for_content_type(content_type: Option<&str>) -> Option<&'static str> {
    let mime = get_mime_type(content_type)?;
    if mime == "text/html" || MARKDOWN_TYPES.contains(&mime.as_str()) {
        return Some("document");
    }
    None
}

pub fn get_mime_type(content_type: Option<&str>) -> Option<String> {
    let content_type = content_type?;
    if content_type.is_empty() {
        return None;
    }
    let first = content_type.split(';').next().unwrap_or("");
    let mime = wire::trim(first).to_lowercase();
    if mime.is_empty() { None } else { Some(mime) }
}

fn markdown_to_html(content: &str) -> String {
    use pulldown_cmark::{html, Event, Options, Parser};
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH;
    // `breaks: true`: soft line breaks become <br>.
    let parser = Parser::new_ext(content, options).map(|event| match event {
        Event::SoftBreak => Event::HardBreak,
        other => other,
    });
    let mut out = String::new();
    html::push_html(&mut out, parser);
    out
}

/// Converts Markdown when requested, then sanitizes the submitted HTML.
pub fn prepare_document_content(content: &str, content_type: Option<&str>) -> String {
    let mime = get_mime_type(content_type).unwrap_or_default();
    let prepared = if MARKDOWN_TYPES.contains(&mime.as_str()) {
        markdown_to_html(content)
    } else {
        content.to_string()
    };
    sanitize_document_html(&prepared)
}

// ---------------------------------------------------------------------------
// Sanitizer
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Policy {
    Document,
    Svg,
    /// Rendered message markdown (chat, comments, canvas bodies): a short allow-list.
    Message,
}

const MESSAGE_DROP_TAGS: &[&str] = &[
    "base", "canvas", "embed", "form", "iframe", "link", "math", "meta", "object", "option",
    "script", "select", "style", "svg", "textarea",
];

const MESSAGE_TAGS: &[&str] = &[
    "a", "article", "blockquote", "br", "caption", "code", "colgroup", "dd", "del", "details",
    "div", "dl", "dt", "em", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
    "header", "hr", "img", "li", "mark", "ol", "p", "pre", "s", "section", "small", "span",
    "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u",
    "ul", "wbr", "document-mention", "input", "user-mention",
];

/// Attributes that must be plain integers under the message policy.
const SIZE_ATTRIBUTES: &[&str] = &["colspan", "height", "rowspan", "width"];

fn policy_keeps_attribute(policy: Policy, tag: &str, attribute: &str) -> bool {
    if policy != Policy::Message {
        return true;
    }
    if matches!(attribute, "class" | "title") {
        return true;
    }
    match tag {
        "a" => matches!(attribute, "href" | "target"),
        "img" => matches!(attribute, "alt" | "height" | "src" | "width"),
        "input" => matches!(attribute, "checked" | "disabled" | "type"),
        "td" | "th" => matches!(attribute, "colspan" | "rowspan"),
        _ if tag.ends_with("-mention") => {
            matches!(attribute, "data-document-id" | "data-href" | "email")
        }
        _ => false,
    }
}

fn is_plain_size(value: &str) -> bool {
    (1..=4).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit())
}

const DOCUMENT_DROP_TAGS: &[&str] = &[
    "base", "embed", "form", "frame", "frameset", "head", "iframe", "link", "listing", "math",
    "meta", "noembed", "noframes", "noscript", "object", "plaintext", "script", "style",
    "template", "textarea", "title", "xmp",
];

const DOCUMENT_TAGS: &[&str] = &[
    "a", "abbr", "address", "article", "aside", "audio", "b", "bdi", "bdo", "blockquote", "br",
    "button", "canvas", "caption", "cite", "code", "col", "colgroup", "data", "dd", "del",
    "details", "dfn", "dialog", "div", "dl", "dt", "em", "fieldset", "figcaption", "figure",
    "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "i", "img", "input",
    "ins", "kbd", "label", "legend", "li", "main", "mark", "menu", "meter", "nav", "ol",
    "optgroup", "option", "output", "p", "picture", "pre", "progress", "q", "rp", "rt", "ruby",
    "s", "samp", "section", "select", "small", "source", "span", "strong", "sub", "summary",
    "sup", "svg", "table", "tbody", "td", "tfoot", "th", "thead", "time", "tr", "track", "u",
    "ul", "var", "video", "wbr", "", "", "", "", "", "",
];

const SVG_DROP_TAGS: &[&str] = &[
    "animate", "animatemotion", "animatetransform", "discard", "foreignobject", "handler",
    "script", "set", "style",
];

const SVG_TAGS: &[&str] = &[
    "circle", "clippath", "defs", "desc", "ellipse", "feblend", "fecolormatrix",
    "fecomponenttransfer", "fecomposite", "feconvolvematrix", "fediffuselighting",
    "fedisplacementmap", "fedistantlight", "fedropshadow", "feflood", "fefunca", "fefuncb",
    "fefuncg", "fefuncr", "fegaussianblur", "femerge", "femergenode", "femorphology", "feoffset",
    "fepointlight", "fespecularlighting", "fespotlight", "fetile", "feturbulence", "filter", "g",
    "image", "line", "lineargradient", "marker", "mask", "metadata", "path", "pattern",
    "polygon", "polyline", "radialgradient", "rect", "stop", "svg", "switch", "symbol", "text",
    "textpath", "title", "tspan", "use", "view", "", "",
];

const DANGEROUS_ATTRIBUTES: &[&str] = &[
    "action", "background", "classid", "codebase", "data", "dynsrc", "formaction", "http-equiv",
    "is", "lowsrc", "ping", "srcdoc", "srcset",
];

const URL_ATTRIBUTES: &[&str] = &["cite", "href", "longdesc", "manifest", "poster", "profile", "src", "xlink:href"];
const MEDIA_URL_ATTRIBUTES: &[&str] = &["poster", "src", "xlink:href"];
const MEDIA_TAGS: &[&str] = &["audio", "image", "img", "input", "source", "track", "video"];
const SAFE_LINK_PROTOCOLS: &[&str] = &["http:", "https:", "mailto:", "tel:"];
const SAFE_MEDIA_PROTOCOLS: &[&str] = &["http:", "https:", "blob:"];

const MAX_HTML_BLOCK_DEPTH: usize = 4;
const MAX_ELEMENT_DEPTH: usize = 256;

fn policy_drops(policy: Policy, name: &str) -> bool {
    match policy {
        Policy::Document => DOCUMENT_DROP_TAGS.contains(&name),
        Policy::Svg => SVG_DROP_TAGS.contains(&name),
        Policy::Message => MESSAGE_DROP_TAGS.contains(&name),
    }
}

fn policy_keeps(policy: Policy, name: &str) -> bool {
    match policy {
        Policy::Document => {
            (!name.is_empty() && DOCUMENT_TAGS.contains(&name)) || name.contains('-')
        }
        Policy::Svg => !name.is_empty() && SVG_TAGS.contains(&name),
        Policy::Message => MESSAGE_TAGS.contains(&name),
    }
}

fn attribute_name_regex() -> &'static Regex {
    crate::static_regex!(r"^[a-z_:][a-z0-9_:.-]*$")
}

fn inline_image_regex() -> &'static Regex {
    crate::static_regex!(r"(?i)^data:image/(?:apng|avif|bmp|gif|jpeg|jpg|png|webp|x-icon)[;,]")
}

fn is_sanitizable_attribute_name(name: &str) -> bool {
    if !attribute_name_regex().is_match(name) {
        return false;
    }
    if name.starts_with("on") {
        return false;
    }
    !DANGEROUS_ATTRIBUTES.contains(&name)
}

/// The value a browser will actually resolve: tab, LF and CR dropped, leading
/// and trailing C0 controls and spaces ignored.
fn normalize_url_whitespace(value: &str) -> String {
    let stripped: String = value.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
    stripped.trim_matches(|c: char| (c as u32) <= 0x20).to_string()
}

/// Is this attribute value a URL we are willing to hand a browser?
pub fn is_safe_url_value(value: &str, local_only: bool, media: bool) -> bool {
    let decoded =
        normalize_url_whitespace(&decode_html_entities(&normalize_url_whitespace(value)));
    if decoded.is_empty() {
        return true;
    }
    if media && inline_image_regex().is_match(&decoded) {
        return true;
    }
    if local_only {
        return decoded.starts_with('#');
    }
    let region_end = decoded.find(|c| c == '/' || c == '?' || c == '#').unwrap_or(decoded.len());
    let scheme_region = &decoded[..region_end];
    if scheme_region.contains('&') {
        return false;
    }
    if !scheme_region.contains(':') {
        return true;
    }
    // `new URL(decoded).protocol`: a valid scheme, lowercased, with its colon.
    let colon = match decoded.find(':') {
        Some(c) => c,
        None => return false,
    };
    let scheme = &decoded[..colon];
    let mut chars = scheme.chars();
    let valid = match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {
            chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        }
        _ => false,
    };
    if !valid {
        return false;
    }
    let protocol = format!("{}:", scheme.to_lowercase());
    let allowed: &[&str] = if media { SAFE_MEDIA_PROTOCOLS } else { SAFE_LINK_PROTOCOLS };
    allowed.contains(&protocol.as_str())
}

/// Splits a declaration list on the semicolons that end a declaration.
fn split_style_declarations(value: &str) -> Vec<String> {
    let mut declarations: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for c in value.chars() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                }
                current.push(c);
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                    current.push(c);
                } else if c == ';' {
                    declarations.push(std::mem::take(&mut current));
                } else {
                    current.push(c);
                }
            }
        }
    }
    declarations.push(current);
    declarations
}

fn is_resource_loading_declaration(declaration: &str) -> bool {
    let lower = declaration.to_lowercase();
    lower.contains("url(")
        || lower.contains("image-set(")
        || lower.contains("expression(")
        || lower.contains("javascript:")
        || lower.contains("@import")
        || declaration.contains('\\')
        || declaration.contains('&')
}

/// The declarations of an inline style that cannot load a resource, None when
/// none are left. An untouched style is returned as it came in.
fn sanitized_style_value(value: &str) -> Option<String> {
    let declarations = split_style_declarations(&decode_html_entities(value));
    if !declarations.iter().any(|d| is_resource_loading_declaration(d)) {
        return Some(value.to_string());
    }
    let safe: Vec<&String> = declarations
        .iter()
        .filter(|d| !wire::trim(d).is_empty() && !is_resource_loading_declaration(d))
        .collect();
    if safe.is_empty() {
        None
    } else {
        let joined: Vec<&str> = safe.iter().map(|s| s.as_str()).collect();
        Some(format!("{};", joined.join(";")))
    }
}

fn escape_sanitized_text(value: &str) -> String {
    value.replace('<', "&lt;")
}

fn escape_sanitized_attribute_value(value: &str) -> String {
    value.replace('"', "&quot;").replace('<', "&lt;")
}

fn attribute_key(attribute: &HtmlAttribute) -> String {
    attribute.name.to_lowercase()
}

fn sanitized_attributes(tag: &HtmlTag, name: &str, policy: Policy, skip: Option<&str>) -> String {
    let mut attrs: Vec<String> = Vec::new();
    let mut kept_href = false;
    let mut kept_rel = false;
    let mut kept_target = false;

    for attribute in &tag.attributes {
        let key = attribute_key(attribute);
        if skip == Some(key.as_str()) {
            continue;
        }
        if !is_sanitizable_attribute_name(&key) || !policy_keeps_attribute(policy, name, &key) {
            continue;
        }
        let value = match &attribute.value {
            // A valueless attribute stays valueless.
            None => {
                attrs.push(key);
                continue;
            }
            Some(v) => v.value.clone(),
        };
        let mut value = value;
        if URL_ATTRIBUTES.contains(&key.as_str()) {
            let media = MEDIA_URL_ATTRIBUTES.contains(&key.as_str()) || MEDIA_TAGS.contains(&name);
            if !is_safe_url_value(&value, policy == Policy::Svg, media) {
                continue;
            }
        } else if key == "style" {
            match sanitized_style_value(&value) {
                Some(style) => value = style,
                None => continue,
            }
        } else if policy == Policy::Message
            && SIZE_ATTRIBUTES.contains(&key.as_str())
            && !is_plain_size(&value)
        {
            continue;
        }
        if key == "href" {
            kept_href = true;
        }
        if key == "rel" {
            kept_rel = true;
        }
        if key == "target" {
            kept_target = true;
        }
        attrs.push(format!("{}=\"{}\"", key, escape_sanitized_attribute_value(&value)));
    }

    // The document policy hardens only links that open a new tab, the message policy every link.
    let hardens = match policy {
        Policy::Document => kept_target,
        Policy::Message => true,
        Policy::Svg => false,
    };
    if name == "a" && kept_href && !kept_rel && hardens {
        attrs.push("rel=\"noopener noreferrer\"".to_string());
    }

    if attrs.is_empty() { String::new() } else { format!(" {}", attrs.join(" ")) }
}

fn is_html_block(tag: &HtmlTag) -> bool {
    let found = tag.attributes.iter().find(|a| attribute_key(a) == "data-block");
    match found {
        Some(attribute) => match &attribute.value {
            Some(v) => v.value == "html",
            None => true,
        },
        None => true,
    }
}

fn sanitize_html_block(tag: &HtmlTag, policy: Policy, block_depth: usize, depth: usize) -> String {
    let attrs = sanitized_attributes(tag, "vektor-block", policy, Some("data-props"));
    let payload = tag.attributes.iter().find(|a| attribute_key(a) == "data-props");
    let payload = match payload {
        Some(p) => p,
        None => return format!("<vektor-block{}></vektor-block>", attrs),
    };

    let mut source = String::new();
    let raw = payload.value.as_ref().map(|v| v.value.as_str()).unwrap_or("");
    if let Some(decoded) = decode_uri_component(raw) {
        if let Ok(Value::Object(props)) = serde_json::from_str::<Value>(&decoded) {
            if let Some(Value::String(html)) = props.get("html") {
                source = html.clone();
            }
        }
    }

    let sanitized = if block_depth >= MAX_HTML_BLOCK_DEPTH {
        String::new()
    } else {
        sanitize_nodes(&parse_html(&source), policy, block_depth + 1, depth)
    };

    let mut props = serde_json::Map::new();
    props.insert("html".to_string(), Value::String(sanitized));
    let json = serde_json::to_string(&Value::Object(props)).unwrap_or_default();
    format!(
        "<vektor-block{} data-props=\"{}\"></vektor-block>",
        attrs,
        encode_uri_component(&json)
    )
}

fn sanitize_nodes(nodes: &[HtmlNode], policy: Policy, block_depth: usize, depth: usize) -> String {
    let mut out = String::new();
    for node in nodes {
        out.push_str(&sanitize_node(node, policy, block_depth, depth));
    }
    out
}

fn sanitize_node(node: &HtmlNode, policy: Policy, block_depth: usize, depth: usize) -> String {
    let tag = match node {
        HtmlNode::Text(text) => return escape_sanitized_text(&text.value),
        HtmlNode::Tag(tag) => tag,
    };
    if depth >= MAX_ELEMENT_DEPTH {
        return String::new();
    }
    let name = tag.name.to_lowercase();
    // Comments and declarations are dropped with their content.
    if name.starts_with('!') {
        return String::new();
    }
    if policy_drops(policy, &name) {
        return String::new();
    }
    // An `<svg>` subtree is SVG, whatever policy it was found under.
    let scoped = if name == "svg" { Policy::Svg } else { policy };
    let empty: Vec<HtmlNode> = Vec::new();
    let body = tag.body.as_ref().unwrap_or(&empty);

    // An unwrapped element does not nest its children any deeper.
    if !policy_keeps(scoped, &name) {
        return sanitize_nodes(body, scoped, block_depth, depth);
    }
    if name == "vektor-block" && scoped == Policy::Document && is_html_block(tag) {
        return sanitize_html_block(tag, scoped, block_depth, depth);
    }

    let attrs = sanitized_attributes(tag, &name, scoped, None);
    if is_void_tag(&name) {
        return format!("<{}{}>", name, attrs);
    }
    let inner = sanitize_nodes(body, scoped, block_depth, depth + 1);
    format!("<{}{}>{}</{}>", name, attrs, inner, name)
}

/// Rendered message markdown, safe to hand `innerHTML`.
pub fn sanitize_message_html(html: &str) -> String {
    if wire::trim(html).is_empty() {
        return String::new();
    }
    sanitize_nodes(&parse_html(html), Policy::Message, 0, 0)
}

/// Document HTML, safe to store and to hand `innerHTML`.
pub fn sanitize_document_html(html: &str) -> String {
    if wire::trim(html).is_empty() {
        return String::new();
    }
    sanitize_nodes(&parse_html(html), Policy::Document, 0, 0)
}

#[allow(dead_code)]
fn _unused(_: &HashSet<String>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_types() {
        assert_eq!(get_mime_type(Some("Text/HTML; charset=utf-8")).as_deref(), Some("text/html"));
        assert_eq!(get_document_type_for_content_type(Some("text/markdown")), Some("document"));
        assert_eq!(get_document_type_for_content_type(Some("image/png")), None);
        assert_eq!(get_document_type_for_content_type(None), None);
    }

    #[test]
    fn sanitizer_removes_executable_markup() {
        assert_eq!(
            sanitize_document_html("<p onclick=\"x()\">a<script>alert(1)</script></p>"),
            "<p>a</p>"
        );
        assert_eq!(
            sanitize_document_html("<a href=\"javascript:alert(1)\">x</a>"),
            "<a>x</a>"
        );
        assert_eq!(sanitize_document_html("<p>a &amp; b</p>"), "<p>a &amp; b</p>");
    }

    #[test]
    fn sanitizer_keeps_safe_documents_byte_stable() {
        let html = "<p style=\"text-align: center;\">x</p><img src=\"/f/a.png\" alt=\"a\">";
        assert_eq!(sanitize_document_html(html), html);
        let link = "<a target=\"_blank\" href=\"https://e.com\">x</a>";
        assert_eq!(
            sanitize_document_html(link),
            "<a target=\"_blank\" href=\"https://e.com\" rel=\"noopener noreferrer\">x</a>"
        );
    }

    #[test]
    fn sanitizer_strips_resource_loading_css() {
        assert_eq!(
            sanitize_document_html("<p style=\"color: red; background: url(//x)\">x</p>"),
            "<p style=\"color: red;\">x</p>"
        );
    }
}
