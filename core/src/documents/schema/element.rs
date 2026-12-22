use crate::wire;
use super::specs::{HtmlAttrs, HtmlVal, SpecElement};
use regex::Regex;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct HtmlAttrValue {
    pub value: String,
    pub quote: Option<char>,
}

#[derive(Debug, Clone)]
pub struct HtmlAttribute {
    pub name: String,
    pub value: Option<HtmlAttrValue>,
}

#[derive(Debug, Clone)]
pub struct HtmlText {
    pub value: String,
}

#[derive(Debug, Clone)]
pub struct HtmlTag {
    pub name: String,
    pub attributes: Vec<HtmlAttribute>,
    pub body: Option<Vec<HtmlNode>>,
    pub raw: Option<String>,
}

#[derive(Debug, Clone)]
pub enum HtmlNode {
    Text(HtmlText),
    Tag(HtmlTag),
}

pub const VOID_TAGS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source",
    "track", "wbr",
];

pub fn is_void_tag(name: &str) -> bool {
    VOID_TAGS.contains(&name)
}

pub fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn escape_html_text(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn is_ws_byte(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0C)
}

fn is_parser_void(name: &str) -> bool {
    is_void_tag(name) || name == "param" || name == "keygen"
}

fn push_node(root: &mut Vec<HtmlNode>, stack: &mut Vec<HtmlTag>, mut node: HtmlNode) {
    if let HtmlNode::Tag(tag) = &mut node {
        tag.attributes.shrink_to_fit();
        if let Some(body) = &mut tag.body {
            body.shrink_to_fit();
        }
    }
    match stack.last_mut() {
        Some(top) => {
            if let Some(body) = top.body.as_mut() {
                body.push(node);
            }
        }
        None => root.push(node),
    }
}

fn parse_open_tag(input: &str, i: usize) -> (HtmlTag, usize, bool) {
    let b = input.as_bytes();
    let len = b.len();
    let mut p = i + 1;
    let name_start = p;
    while p < len && !is_ws_byte(b[p]) && b[p] != b'>' && b[p] != b'/' {
        p += 1;
    }
    let name = input[name_start..p].to_string();
    let mut attributes: Vec<HtmlAttribute> = Vec::new();
    let mut self_closing = false;
    let end;
    loop {
        while p < len && is_ws_byte(b[p]) {
            p += 1;
        }
        if p >= len {
            end = len;
            break;
        }
        if b[p] == b'>' {
            p += 1;
            end = p;
            break;
        }
        if b[p] == b'/' && p + 1 < len && b[p + 1] == b'>' {
            self_closing = true;
            p += 2;
            end = p;
            break;
        }
        let ns = p;
        p += 1;
        while p < len
            && !is_ws_byte(b[p])
            && b[p] != b'='
            && b[p] != b'>'
            && !(b[p] == b'/' && p + 1 < len && b[p + 1] == b'>')
        {
            p += 1;
        }
        let attr_name = input[ns..p].to_string();
        while p < len && is_ws_byte(b[p]) {
            p += 1;
        }
        let mut value: Option<HtmlAttrValue> = None;
        if p < len && b[p] == b'=' {
            p += 1;
            while p < len && is_ws_byte(b[p]) {
                p += 1;
            }
            if p < len && (b[p] == b'"' || b[p] == b'\'') {
                let q = b[p];
                p += 1;
                let vs = p;
                while p < len && b[p] != q {
                    p += 1;
                }
                value = Some(HtmlAttrValue { value: input[vs..p].to_string(), quote: Some(q as char) });
                if p < len {
                    p += 1;
                }
            } else {
                let vs = p;
                while p < len && !is_ws_byte(b[p]) && b[p] != b'>' {
                    p += 1;
                }
                value = Some(HtmlAttrValue { value: input[vs..p].to_string(), quote: None });
            }
        }
        attributes.push(HtmlAttribute { name: attr_name, value });
    }
    (
        HtmlTag { name, attributes, body: Some(Vec::new()), raw: None },
        end,
        self_closing,
    )
}

pub fn parse_html(input: &str) -> Vec<HtmlNode> {
    let b = input.as_bytes();
    let len = b.len();
    let mut root: Vec<HtmlNode> = Vec::new();
    let mut stack: Vec<HtmlTag> = Vec::new();
    let mut i = 0usize;
    let mut text_start = 0usize;

    while i < len {
        if b[i] != b'<' {
            i += 1;
            continue;
        }
        let rest = &input[i..];

        if rest.starts_with("<!--") {
            flush_text(&mut root, &mut stack, input, text_start, i);
            let content_start = i + 4;
            let (content_end, end) = match input[content_start..].find("-->") {
                Some(o) => (content_start + o, content_start + o + 3),
                None => (len, len),
            };
            let tag = HtmlTag {
                name: "!--".to_string(),
                attributes: Vec::new(),
                body: Some(vec![HtmlNode::Text(HtmlText {
                    value: input[content_start..content_end].to_string(),
                })]),
                raw: Some(input[i..end].to_string()),
            };
            push_node(&mut root, &mut stack, HtmlNode::Tag(tag));
            i = end;
            text_start = i;
            continue;
        }
        if rest.starts_with("<!") {
            flush_text(&mut root, &mut stack, input, text_start, i);
            let end = match input[i..].find('>') {
                Some(o) => i + o + 1,
                None => len,
            };
            let mut name_end = i + 2;
            while name_end < end && !is_ws_byte(b[name_end]) && b[name_end] != b'>' {
                name_end += 1;
            }
            let tag = HtmlTag {
                name: format!("!{}", &input[i + 2..name_end]),
                attributes: Vec::new(),
                body: None,
                raw: Some(input[i..end].to_string()),
            };
            push_node(&mut root, &mut stack, HtmlNode::Tag(tag));
            i = end;
            text_start = i;
            continue;
        }
        if rest.starts_with("</") {
            let ns = i + 2;
            if ns < len && !is_ws_byte(b[ns]) && b[ns] != b'>' {
                flush_text(&mut root, &mut stack, input, text_start, i);
                let mut ne = ns;
                while ne < len && !is_ws_byte(b[ne]) && b[ne] != b'>' {
                    ne += 1;
                }
                let name = input[ns..ne].to_lowercase();
                let end = match input[ne..].find('>') {
                    Some(o) => ne + o + 1,
                    None => len,
                };
                let found = stack.iter().rposition(|t| t.name.to_lowercase() == name);
                if let Some(idx) = found {
                    while stack.len() > idx + 1 {
                        if let Some(t) = stack.pop() {
                            push_node(&mut root, &mut stack, HtmlNode::Tag(t));
                        }
                    }
                    if let Some(t) = stack.pop() {
                        push_node(&mut root, &mut stack, HtmlNode::Tag(t));
                    }
                }
                i = end;
                text_start = i;
                continue;
            }
            i += 1;
            continue;
        }
        if i + 1 < len && b[i + 1].is_ascii_alphabetic() {
            flush_text(&mut root, &mut stack, input, text_start, i);
            let (mut tag, mut next, self_closing) = parse_open_tag(input, i);
            let lname = tag.name.to_lowercase();
            if self_closing || is_parser_void(&lname) {
                tag.body = None;
                push_node(&mut root, &mut stack, HtmlNode::Tag(tag));
            } else if lname == "script" || lname == "style" {
                let rest_lower = input[next..].to_ascii_lowercase();
                let close = format!("</{}", lname);
                let (raw_end, tag_end) = match rest_lower.find(&close) {
                    Some(o) => {
                        let close_start = next + o;
                        let te = match input[close_start..].find('>') {
                            Some(c) => close_start + c + 1,
                            None => len,
                        };
                        (close_start, te)
                    }
                    None => (len, len),
                };
                let mut body: Vec<HtmlNode> = Vec::new();
                if raw_end > next {
                    body.push(HtmlNode::Text(HtmlText {
                        value: input[next..raw_end].to_string(),
                    }));
                }
                tag.body = Some(body);
                next = tag_end;
                push_node(&mut root, &mut stack, HtmlNode::Tag(tag));
            } else {
                stack.push(tag);
            }
            i = next;
            text_start = i;
            continue;
        }
        i += 1;
    }
    flush_text(&mut root, &mut stack, input, text_start, len);
    while let Some(t) = stack.pop() {
        push_node(&mut root, &mut stack, HtmlNode::Tag(t));
    }
    root
}

fn flush_text(
    root: &mut Vec<HtmlNode>,
    stack: &mut Vec<HtmlTag>,
    input: &str,
    from: usize,
    to: usize,
) {
    if to > from {
        let node = HtmlNode::Text(HtmlText { value: input[from..to].to_string() });
        push_node(root, stack, node);
    }
}

fn entity_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)&(?:#x([0-9a-f]+);?|#([0-9]+);?|(nbsp|amp|lt|gt|quot|apos);)").unwrap()
    })
}

fn decoded_code_point(value: &str, radix: u32, original: &str) -> String {
    match u32::from_str_radix(value, radix) {
        Ok(cp) if cp <= 0x10FFFF => match char::from_u32(cp) {
            Some(c) => c.to_string(),
            None => original.to_string(),
        },
        _ => original.to_string(),
    }
}

pub fn decode_html_entities(value: &str) -> String {
    if !value.contains('&') {
        return value.to_string();
    }
    entity_regex()
        .replace_all(value, |caps: &regex::Captures| {
            let whole = caps.get(0).map(|m| m.as_str()).unwrap_or("");
            if let Some(hex) = caps.get(1) {
                return decoded_code_point(hex.as_str(), 16, whole);
            }
            if let Some(dec) = caps.get(2) {
                return decoded_code_point(dec.as_str(), 10, whole);
            }
            match caps.get(3).map(|m| m.as_str().to_lowercase()).as_deref() {
                Some("nbsp") => " ".to_string(),
                Some("amp") => "&".to_string(),
                Some("lt") => "<".to_string(),
                Some("gt") => ">".to_string(),
                Some("quot") => "\"".to_string(),
                Some("apos") => "'".to_string(),
                _ => whole.to_string(),
            }
        })
        .into_owned()
}

fn attrs_to_string(attrs: &[HtmlAttribute]) -> String {
    let parts: Vec<String> = attrs
        .iter()
        .map(|attr| match &attr.value {
            None => attr.name.clone(),
            Some(v) => {
                let quote = v.quote.unwrap_or('"');
                format!("{}={}{}{}", attr.name, quote, v.value, quote)
            }
        })
        .collect();
    parts.join(" ")
}

pub fn reconstruct_node(node: &HtmlNode) -> String {
    match node {
        HtmlNode::Text(t) => t.value.clone(),
        HtmlNode::Tag(tag) => {
            if let Some(raw) = &tag.raw {
                return raw.clone();
            }
            let attrs = if tag.attributes.is_empty() {
                String::new()
            } else {
                format!(" {}", attrs_to_string(&tag.attributes))
            };
            if is_void_tag(&tag.name.to_lowercase()) {
                return format!("<{}{}>", tag.name, attrs);
            }
            let mut body = String::new();
            for child in tag.body.iter().flatten() {
                body.push_str(&reconstruct_node(child));
            }
            format!("<{}{}>{}</{}>", tag.name, attrs, body, tag.name)
        }
    }
}

pub fn parse_style(value: &str) -> Vec<(String, String)> {
    let mut declarations: Vec<(String, String)> = Vec::new();
    for declaration in value.split(';') {
        let sep = match declaration.find(':') {
            Some(s) => s,
            None => continue,
        };
        let property = wire::trim(&declaration[..sep]).to_lowercase();
        if property.is_empty() {
            continue;
        }
        let v = wire::trim(&declaration[sep + 1..]).to_string();
        style_set(&mut declarations, property, v);
    }
    declarations
}

pub fn style_set(declarations: &mut Vec<(String, String)>, property: String, value: String) {
    for entry in declarations.iter_mut() {
        if entry.0 == property {
            entry.1 = value;
            return;
        }
    }
    declarations.push((property, value));
}

pub fn text_content(nodes: &[HtmlNode]) -> String {
    let mut out = String::new();
    for node in nodes {
        match node {
            HtmlNode::Text(t) => out.push_str(&decode_html_entities(&t.value)),
            HtmlNode::Tag(tag) => {
                if let Some(body) = &tag.body {
                    out.push_str(&text_content(body));
                }
            }
        }
    }
    out
}

pub struct TagElement<'a> {
    pub node: &'a HtmlTag,
}

impl<'a> TagElement<'a> {
    pub fn new(node: &'a HtmlTag) -> TagElement<'a> {
        TagElement { node }
    }
}

impl<'a> SpecElement for TagElement<'a> {
    fn tag(&self) -> String {
        self.node.name.to_lowercase()
    }

    fn attr(&self, name: &str) -> Option<String> {
        for attribute in &self.node.attributes {
            if attribute.name.to_lowercase() != name {
                continue;
            }
            let raw = attribute.value.as_ref().map(|v| v.value.as_str()).unwrap_or("");
            return Some(decode_html_entities(raw));
        }
        None
    }

    fn text(&self) -> String {
        match &self.node.body {
            Some(body) => text_content(body),
            None => String::new(),
        }
    }

    fn first_child_attr(&self, name: &str) -> Option<String> {
        for child in self.node.body.iter().flatten() {
            if let HtmlNode::Tag(tag) = child {
                return TagElement::new(tag).attr(name);
            }
        }
        None
    }
}

pub struct AttrsElement {
    pub tag_name: String,
    pub attrs: HtmlAttrs,
}

impl AttrsElement {
    pub fn new(tag: &str, attrs: &HtmlAttrs) -> AttrsElement {
        AttrsElement { tag_name: tag.to_string(), attrs: attrs.clone() }
    }
}

impl SpecElement for AttrsElement {
    fn tag(&self) -> String {
        self.tag_name.clone()
    }

    fn attr(&self, name: &str) -> Option<String> {
        match self.attrs.iter().find(|(n, _)| n == name) {
            Some((_, HtmlVal::Null)) | None => None,
            Some((_, v)) => Some(v.to_js_string()),
        }
    }

    fn text(&self) -> String {
        String::new()
    }

    fn first_child_attr(&self, _name: &str) -> Option<String> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nested_markup() {
        let nodes = parse_html("<p class=\"a\">x<br>y</p>");
        assert_eq!(nodes.len(), 1);
        match &nodes[0] {
            HtmlNode::Tag(t) => {
                assert_eq!(t.name, "p");
                assert_eq!(t.body.as_ref().unwrap().len(), 3);
            }
            _ => panic!("expected tag"),
        }
    }

    #[test]
    fn decodes_entities_once() {
        assert_eq!(decode_html_entities("a &amp;lt; &#106;&#x41; &nbsp;"), "a &lt; jA  ");
    }

    #[test]
    fn reconstructs_source() {
        let html = "<figure class=\"x\"><figcaption>c</figcaption></figure>";
        let nodes = parse_html(html);
        assert_eq!(reconstruct_node(&nodes[0]), html);
    }

    #[test]
    fn style_parsing() {
        let s = parse_style("Color: red; font-weight : bold;");
        assert_eq!(s, vec![("color".to_string(), "red".to_string()), ("font-weight".to_string(), "bold".to_string())]);
    }
}
