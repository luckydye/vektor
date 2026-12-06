//! Port of `server/src/documents/schema/specs.ts`.
//!
//! The document schema, declared once: how every node and mark is recognised in
//! HTML, which attributes it carries, what content it may hold and how it is
//! written back out. The TS table holds closures per attribute; here those are
//! the closed `AttrKind` / `MatcherAttrs` / `Guard` enums, interpreted by
//! `parse_attr` / `render_attr` / `matches`. Order of every table (marks first,
//! then nodes; attributes in declaration order) is load-bearing: it decides
//! rule priority, attribute order in HTML and the order of marks in a set.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use crate::wire;
use crate::time;

// ---------------------------------------------------------------------------
// Document model
// ---------------------------------------------------------------------------

/// Attribute map. Insertion order is preserved (serde_json `preserve_order`),
/// which mirrors the key order of a JS object.
pub type Attrs = serde_json::Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocMark {
    #[serde(rename = "type")]
    pub ty: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attrs: Option<Attrs>,
}

/// A node of the document tree, in the same shape ProseMirror uses for JSON.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocNode {
    #[serde(rename = "type")]
    pub ty: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attrs: Option<Attrs>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<DocNode>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marks: Option<Vec<DocMark>>,
}

impl DocNode {
    /// A bare node of the given type.
    pub fn new(ty: &str) -> DocNode {
        DocNode { ty: ty.to_string(), attrs: None, content: None, text: None, marks: None }
    }

    /// A text node without marks.
    pub fn text_node(text: &str) -> DocNode {
        DocNode {
            ty: "text".to_string(),
            attrs: None,
            content: None,
            text: Some(text.to_string()),
            marks: None,
        }
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// The slice of an element the schema reads while parsing.
pub trait SpecElement {
    /// Lowercased tag name.
    fn tag(&self) -> String;
    /// Attribute value, or None when absent.
    fn attr(&self, name: &str) -> Option<String>;
    /// Inline style declaration, `""` when unset.
    fn style(&self, property: &str) -> String {
        super::element::parse_style(&self.attr("style").unwrap_or_default())
            .into_iter()
            .find(|(p, _)| p == property)
            .map(|(_, v)| v)
            .unwrap_or_default()
    }
    /// Text of the whole subtree, character references decoded.
    fn text(&self) -> String;
    /// `children()[0]?.attr(name)` in the TS: the first element child's attribute.
    fn first_child_attr(&self, name: &str) -> Option<String>;
}

// ---------------------------------------------------------------------------
// JS value helpers
// ---------------------------------------------------------------------------

/// Recursively turns integral floats into integers (what `JSON.parse` yields).
pub fn normalize_json(value: Value) -> Value {
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f) if n.is_f64() => wire::number_value(f),
            _ => Value::Number(n),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(normalize_json).collect()),
        Value::Object(map) => {
            let mut out = Attrs::new();
            for (k, v) in map {
                out.insert(k, normalize_json(v));
            }
            Value::Object(out)
        }
        other => other,
    }
}

const MONTHS: &[&str] = &[
    "January", "February", "March", "April", "May", "June", "July", "August", "September",
    "October", "November", "December",
];

/// `new Date(value).toLocaleDateString("en-AU", {year, month: "long", day})`
/// for ISO dates (`YYYY-MM-DD`, optionally followed by a time), assuming a UTC
/// server. Anything else is `"Invalid Date"`, which is what JS yields.
pub fn format_date(value: &str) -> String {
    let b = value.as_bytes();
    let digits = |from: usize, to: usize| -> Option<u32> {
        if to > b.len() {
            return None;
        }
        let part = &value[from..to];
        if part.chars().all(|c| c.is_ascii_digit()) {
            part.parse::<u32>().ok()
        } else {
            None
        }
    };
    let ok_shape = b.len() >= 10 && b[4] == b'-' && b[7] == b'-' && (b.len() == 10 || b[10] == b'T' || b[10] == b' ');
    if ok_shape {
        if let (Some(y), Some(m), Some(d)) = (digits(0, 4), digits(5, 7), digits(8, 10)) {
            if (1..=12).contains(&m) && (1..=31).contains(&d) {
                return format!("{} {} {}", d, MONTHS[(m - 1) as usize], y);
            }
        }
    }
    "Invalid Date".to_string()
}

// ---------------------------------------------------------------------------
// HTML attribute sets
// ---------------------------------------------------------------------------

/// A value an element renders an attribute with. `Null` stands for both
/// `null` and `undefined`: never written.
#[derive(Debug, Clone, PartialEq)]
pub enum HtmlVal {
    Null,
    Str(String),
    Num(f64),
}

impl HtmlVal {
    /// `String(value)` for a non-null value.
    pub fn to_js_string(&self) -> String {
        match self {
            HtmlVal::Null => "null".to_string(),
            HtmlVal::Str(s) => s.clone(),
            HtmlVal::Num(n) => wire::number_to_string(*n),
        }
    }
}

/// An ordered attribute map. Setting an existing name keeps its position, like
/// assigning to a JS object key.
pub type HtmlAttrs = Vec<(String, HtmlVal)>;

pub fn html_set(attrs: &mut HtmlAttrs, name: &str, value: HtmlVal) {
    for entry in attrs.iter_mut() {
        if entry.0 == name {
            entry.1 = value;
            return;
        }
    }
    attrs.push((name.to_string(), value));
}

pub fn html_get<'a>(attrs: &'a HtmlAttrs, name: &str) -> Option<&'a HtmlVal> {
    attrs.iter().find(|entry| entry.0 == name).map(|entry| &entry.1)
}

/// `{ ...base, ...other }`.
pub fn html_spread(base: &mut HtmlAttrs, other: &HtmlAttrs) {
    for (name, value) in other {
        html_set(base, name, value.clone());
    }
}

/// A JSON attribute value as it is assigned into an `HtmlAttrs` (`value as string`).
pub fn html_val(value: &Value) -> HtmlVal {
    match value {
        Value::Null => HtmlVal::Null,
        Value::String(s) => HtmlVal::Str(s.clone()),
        Value::Number(n) => HtmlVal::Num(n.as_f64().unwrap_or(f64::NAN)),
        other => HtmlVal::Str(wire::value_to_string(other)),
    }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Left margin applied per indent level, in em.
pub const INDENT_STEP_EM: f64 = 2.0;
/// Maximum indent level a block can reach.
pub const MAX_INDENT: i64 = 10;
/// Heading levels the document format supports.
pub const HEADING_LEVELS: [i64; 4] = [1, 2, 3, 4];
/// Fallback column width for table cells, in px.
pub const DEFAULT_COL_WIDTH: i64 = 200;
/// Minimum column width used when a cell has none, in px.
pub const CELL_MIN_WIDTH: f64 = 25.0;

// ---------------------------------------------------------------------------
// Spec entries
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub enum AttrDefault {
    Null,
    Int(i64),
    Str(&'static str),
    Bool(bool),
    /// `[DEFAULT_COL_WIDTH]`
    Colwidth,
    /// `todayIso()`, resolved per call.
    Today,
}

/// What reads and writes an attribute (the closures of the TS `AttrSpec`).
#[derive(Debug, Clone, Copy)]
pub enum AttrKind {
    /// No `parse` / `render`: read with `rawAttr`, written as `{ [name]: value }`.
    Plain,
    Indent,
    TextAlign,
    Width,
    Height,
    Display,
    Span(&'static str),
    Colwidth,
    /// `dataAttr(attribute, fallback)`; the fallback is the spec default.
    Data(&'static str),
    TicketConnectionLabel,
    TicketConnectionUrl,
    JsonData(&'static str),
    PixelData(&'static str),
    SpreadsheetCellStyle,
    Hidden,
    Style(&'static str),
    CodeLanguage,
    OrderedStart,
    TaskChecked,
    TableKind,
    Columns,
    BlockProps,
    DatePicker,
    MentionLabel,
}

#[derive(Debug, Clone)]
pub struct AttrSpec {
    pub name: &'static str,
    pub default: AttrDefault,
    pub kind: AttrKind,
    /// `false` keeps the attribute out of HTML entirely.
    pub rendered: bool,
}

pub fn attr_default(default: &AttrDefault) -> Value {
    match default {
        AttrDefault::Null => Value::Null,
        AttrDefault::Int(n) => Value::from(*n),
        AttrDefault::Str(s) => Value::String((*s).to_string()),
        AttrDefault::Bool(b) => Value::Bool(*b),
        AttrDefault::Colwidth => Value::Array(vec![Value::from(DEFAULT_COL_WIDTH)]),
        AttrDefault::Today => Value::String(time::today_iso()),
    }
}

#[derive(Debug, Clone)]
pub enum Has {
    Present,
    Equals(&'static str),
}

#[derive(Debug, Clone)]
pub struct Without {
    pub attr: &'static str,
    pub starts_with: Option<&'static str>,
    pub contains: Option<&'static str>,
}

/// Matcher guards: what the selector cannot express.
#[derive(Debug, Clone, Copy)]
pub enum Guard {
    /// `<b>` unless `font-weight: normal`.
    BoldB,
    /// `<i>` unless `font-style: normal`.
    ItalicI,
}

/// Attributes a matcher derives from the element itself.
#[derive(Debug, Clone, Copy)]
pub enum MatcherAttrs {
    HeadingLevel(i64),
    UserMention,
}

#[derive(Debug, Clone)]
pub struct Matcher {
    pub tag: String,
    pub has: Vec<(&'static str, Has)>,
    pub without: Option<Without>,
    pub guard: Option<Guard>,
    pub attrs: Option<MatcherAttrs>,
    /// Higher runs first. ProseMirror's parse-rule default is 50.
    pub priority: i32,
}

/// An inline-style rule: any element styled this way carries the mark.
#[derive(Debug, Clone)]
pub struct StyleMatcher {
    pub property: &'static str,
    pub value: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpecKind {
    Node,
    Mark,
}

#[derive(Debug, Clone)]
pub struct Spec {
    pub name: &'static str,
    pub kind: SpecKind,
    pub attrs: Vec<AttrSpec>,
    pub matchers: Vec<Matcher>,
    pub styles: Vec<StyleMatcher>,
    pub needs_node: bool,
    // Node fields.
    pub group: Option<&'static str>,
    /// ProseMirror content expression. None means a leaf.
    pub content: Option<&'static str>,
    /// `Some("")` forbids all marks (code blocks).
    pub marks: Option<&'static str>,
    pub inline: bool,
    pub atom: bool,
    pub top_node: bool,
    /// Whitespace inside is verbatim and nested markup is ignored (`<pre>`).
    pub verbatim: bool,
    // Mark fields.
    pub excludes: Option<&'static str>,
}

impl Spec {
    fn base() -> Spec {
        Spec {
            name: "",
            kind: SpecKind::Node,
            attrs: Vec::new(),
            matchers: Vec::new(),
            styles: Vec::new(),
            needs_node: false,
            group: None,
            content: None,
            marks: None,
            inline: false,
            atom: false,
            top_node: false,
            verbatim: false,
            excludes: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Attribute reading / writing
// ---------------------------------------------------------------------------

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|v| !v.is_empty())
}

/// An attribute no reader claims, typed the way the editor types it
/// (`@tiptap/core`'s `fromString`): numeric strings become numbers, `"true"` /
/// `"false"` booleans.
fn raw_attr(el: &dyn SpecElement, name: &str) -> Option<Value> {
    let value = el.attr(name)?;
    if is_numeric_string(&value) {
        return Some(wire::number_value(value.parse::<f64>().unwrap_or(f64::NAN)));
    }
    if value == "true" {
        return Some(Value::Bool(true));
    }
    if value == "false" {
        return Some(Value::Bool(false));
    }
    Some(Value::String(value))
}

/// `/^[+-]?(?:\d*\.)?\d+$/`
fn is_numeric_string(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let rest = &s[i..];
    match rest.find('.') {
        Some(dot) => {
            let (int_part, frac) = (&rest[..dot], &rest[dot + 1..]);
            int_part.bytes().all(|c| c.is_ascii_digit())
                && !frac.is_empty()
                && frac.bytes().all(|c| c.is_ascii_digit())
        }
        None => !rest.is_empty() && rest.bytes().all(|c| c.is_ascii_digit()),
    }
}

/// A custom block's props: URI-encoded JSON, None when absent or malformed.
fn block_props(el: &dyn SpecElement) -> Option<Value> {
    let value = non_empty(el.attr("data-props"))?;
    let decoded = wire::decode_uri_component(&value)?;
    let parsed: Value = serde_json::from_str(&decoded).ok()?;
    match parsed {
        Value::Null => None,
        other => Some(normalize_json(other)),
    }
}

fn json_data_parse(el: &dyn SpecElement, attribute: &str) -> Option<Value> {
    let value = non_empty(el.attr(attribute))?;
    match serde_json::from_str::<Value>(&value) {
        Ok(Value::Object(map)) => Some(normalize_json(Value::Object(map))),
        _ => None,
    }
}

/// Reads an attribute off a matched element. None is JS `null` / `undefined`:
/// the earlier value (the default) stands.
pub fn parse_attr(spec: &AttrSpec, el: &dyn SpecElement) -> Option<Value> {
    match spec.kind {
        AttrKind::Plain => raw_attr(el, spec.name),
        AttrKind::Indent => {
            let margin = wire::parse_float_prefix(&el.style("margin-left"));
            if margin.is_nan() || margin == 0.0 {
                return Some(Value::from(0));
            }
            let level = wire::round(margin / INDENT_STEP_EM).min(MAX_INDENT as f64);
            Some(wire::number_value(level))
        }
        AttrKind::TextAlign => Some(Value::String(el.style("text-align"))),
        AttrKind::Width => non_empty(el.attr("width"))
            .or_else(|| non_empty(Some(el.style("width"))))
            .map(Value::String),
        AttrKind::Height => non_empty(el.attr("height"))
            .or_else(|| non_empty(Some(el.style("height"))))
            .map(Value::String),
        AttrKind::Display => non_empty(el.attr("data-display")).map(Value::String),
        AttrKind::Span(attribute) => {
            let span = wire::parse_int_prefix(&el.attr(attribute).unwrap_or_default());
            if span.is_finite() && span > 0.0 {
                Some(wire::number_value(span))
            } else {
                Some(Value::from(1))
            }
        }
        AttrKind::Colwidth => match non_empty(el.attr("colwidth")) {
            Some(colwidth) => {
                let widths: Vec<Value> = colwidth
                    .split(',')
                    .map(|width| {
                        let n = wire::parse_int_prefix(width);
                        if n.is_nan() { Value::Null } else { wire::number_value(n) }
                    })
                    .collect();
                Some(Value::Array(widths))
            }
            None => Some(attr_default(&AttrDefault::Colwidth)),
        },
        AttrKind::Data(attribute) => match el.attr(attribute) {
            Some(value) => Some(Value::String(value)),
            None => {
                let fallback = attr_default(&spec.default);
                if fallback.is_null() { None } else { Some(fallback) }
            }
        },
        AttrKind::TicketConnectionLabel | AttrKind::TicketConnectionUrl => {
            el.attr("data-connection-id").map(Value::String)
        }
        AttrKind::JsonData(attribute) => json_data_parse(el, attribute),
        AttrKind::PixelData(attribute) => {
            let value = wire::parse_float_prefix(&el.attr(attribute).unwrap_or_default());
            if value.is_finite() && value > 0.0 { Some(wire::number_value(value)) } else { None }
        }
        AttrKind::SpreadsheetCellStyle => json_data_parse(el, "data-style"),
        AttrKind::Hidden => None,
        AttrKind::Style(property) => non_empty(Some(el.style(property))).map(Value::String),
        AttrKind::CodeLanguage => {
            let class = el.first_child_attr("class")?;
            let language = class
                .split(|c: char| wire::is_whitespace(c))
                .find(|name| name.starts_with("language-"))?;
            Some(Value::String(language["language-".len()..].to_string()))
        }
        AttrKind::OrderedStart => match non_empty(el.attr("start")) {
            Some(start) => {
                let n = wire::parse_int_prefix(&start);
                Some(if n.is_nan() { Value::Null } else { wire::number_value(n) })
            }
            None => Some(Value::from(1)),
        },
        AttrKind::TaskChecked => Some(Value::Bool(el.attr("data-checked").as_deref() == Some("true"))),
        AttrKind::TableKind => el.attr("data-table-kind").map(Value::String),
        AttrKind::Columns => {
            let raw = non_empty(el.attr("data-columns")).unwrap_or_else(|| "2".to_string());
            let n = wire::parse_int_prefix(&raw);
            Some(if n.is_nan() { Value::Null } else { wire::number_value(n) })
        }
        AttrKind::BlockProps => block_props(el),
        AttrKind::DatePicker => {
            Some(Value::String(non_empty(el.attr("data-date")).unwrap_or_else(time::today_iso)))
        }
        AttrKind::MentionLabel => {
            let text = el.text();
            let stripped = match text.strip_prefix('@') {
                Some(rest) => rest.to_string(),
                None => text,
            };
            Some(Value::String(stripped))
        }
    }
}

fn spreadsheet_style_render(value: &Value) -> HtmlAttrs {
    let object = match value {
        Value::Object(map) => map,
        _ => return Vec::new(),
    };
    let mut declarations: Vec<String> = Vec::new();
    let fill_color = object.get("fill").and_then(|f| f.get("color")).and_then(|c| c.as_str());
    if let Some(color) = fill_color {
        declarations.push(format!("background-color: {}", color));
    }
    let font = object.get("font");
    if let Some(color) = font.and_then(|f| f.get("color")).and_then(|c| c.as_str()) {
        declarations.push(format!("color: {}", color));
    }
    if font.and_then(|f| f.get("b")) == Some(&Value::Bool(true)) {
        declarations.push("font-weight: 700".to_string());
    }
    if font.and_then(|f| f.get("i")) == Some(&Value::Bool(true)) {
        declarations.push("font-style: italic".to_string());
    }
    if let Some(sz) = font.and_then(|f| f.get("sz")) {
        if let Value::Number(n) = sz {
            if let Some(f) = n.as_f64() {
                if f.is_finite() {
                    declarations.push(format!("font-size: {}px", wire::number_to_string(f)));
                }
            }
        }
    }
    let horizontal = object
        .get("alignment")
        .and_then(|a| a.get("horizontal"))
        .and_then(|h| h.as_str());
    if let Some(h) = horizontal {
        if h == "left" || h == "center" || h == "right" {
            declarations.push(format!("text-align: {}", h));
        }
    }
    let mut out: HtmlAttrs = vec![(
        "data-style".to_string(),
        HtmlVal::Str(serde_json::to_string(value).unwrap_or_default()),
    )];
    if !declarations.is_empty() {
        out.push(("style".to_string(), HtmlVal::Str(declarations.join("; "))));
    }
    out
}

/// The HTML attributes a value contributes (the `render` of the TS `AttrSpec`).
/// Callers check `rendered` first.
pub fn render_attr(spec: &AttrSpec, value: &Value) -> HtmlAttrs {
    let one = |name: &str, v: HtmlVal| -> HtmlAttrs { vec![(name.to_string(), v)] };
    match spec.kind {
        AttrKind::Plain | AttrKind::Span(_) | AttrKind::OrderedStart | AttrKind::DatePicker => {
            one(spec.name, html_val(value))
        }
        AttrKind::Indent => {
            if wire::truthy(value) {
                one(
                    "style",
                    HtmlVal::Str(format!(
                        "margin-left: {}em",
                        wire::number_to_string(wire::value_to_number(value) * INDENT_STEP_EM)
                    )),
                )
            } else {
                Vec::new()
            }
        }
        AttrKind::TextAlign => {
            if wire::truthy(value) {
                one("style", HtmlVal::Str(format!("text-align: {}", wire::value_to_string(value))))
            } else {
                Vec::new()
            }
        }
        AttrKind::Width => {
            if wire::truthy(value) {
                let px = if value.is_number() { "px" } else { "" };
                vec![
                    ("width".to_string(), html_val(value)),
                    ("style".to_string(), HtmlVal::Str(format!("width: {}{}", wire::value_to_string(value), px))),
                ]
            } else {
                Vec::new()
            }
        }
        AttrKind::Height => {
            if wire::truthy(value) { one("height", html_val(value)) } else { Vec::new() }
        }
        AttrKind::Display => {
            if wire::truthy(value) {
                let style = if value.as_str() == Some("full") { "width: 100%" } else { "" };
                vec![
                    ("data-display".to_string(), html_val(value)),
                    ("style".to_string(), HtmlVal::Str(style.to_string())),
                ]
            } else {
                Vec::new()
            }
        }
        AttrKind::Colwidth => {
            let widths = match value {
                Value::Array(items) => Some(items),
                _ => None,
            };
            match widths {
                None => one("style", HtmlVal::Str(format!("width: {}px", DEFAULT_COL_WIDTH))),
                Some(items) => {
                    let first = match items.first() {
                        None => "undefined".to_string(),
                        Some(v) => wire::value_to_string(v),
                    };
                    let joined = wire::value_to_string(value);
                    vec![
                        ("colwidth".to_string(), HtmlVal::Str(joined)),
                        ("style".to_string(), HtmlVal::Str(format!("width: {}px", first))),
                    ]
                }
            }
        }
        AttrKind::Data(attribute) => one(attribute, html_val(value)),
        AttrKind::TicketConnectionLabel => one("data-connection-label", html_val(value)),
        AttrKind::TicketConnectionUrl => one("data-connection-url", html_val(value)),
        AttrKind::JsonData(attribute) => match value {
            Value::Object(_) | Value::Array(_) => {
                one(attribute, HtmlVal::Str(serde_json::to_string(value).unwrap_or_default()))
            }
            _ => Vec::new(),
        },
        AttrKind::PixelData(attribute) => {
            if let Value::Number(n) = value {
                if let Some(f) = n.as_f64() {
                    if f.is_finite() && f > 0.0 {
                        let rounded = wire::round(f);
                        return vec![
                            (attribute.to_string(), HtmlVal::Num(rounded)),
                            (
                                "style".to_string(),
                                HtmlVal::Str(format!("height: {}px", wire::number_to_string(rounded))),
                            ),
                        ];
                    }
                }
            }
            Vec::new()
        }
        AttrKind::SpreadsheetCellStyle => spreadsheet_style_render(value),
        AttrKind::Hidden | AttrKind::CodeLanguage | AttrKind::MentionLabel => Vec::new(),
        AttrKind::Style(property) => {
            if wire::truthy(value) {
                one("style", HtmlVal::Str(format!("{}: {}", property, wire::value_to_string(value))))
            } else {
                Vec::new()
            }
        }
        AttrKind::TaskChecked => one("data-checked", HtmlVal::Str(wire::value_to_string(value))),
        AttrKind::TableKind => {
            if value.as_str() == Some("spreadsheet") {
                one("data-table-kind", HtmlVal::Str("spreadsheet".to_string()))
            } else {
                Vec::new()
            }
        }
        AttrKind::Columns => one("data-columns", html_val(value)),
        AttrKind::BlockProps => {
            if value.is_null() {
                Vec::new()
            } else {
                let json = serde_json::to_string(value).unwrap_or_default();
                one("data-props", HtmlVal::Str(wire::encode_uri_component(&json)))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Render trees
// ---------------------------------------------------------------------------

/// A child of a render tree: ProseMirror's `0` hole, text, or an element.
#[derive(Debug, Clone)]
pub enum RenderChild {
    Hole,
    Text(String),
    Tree(RenderTree),
}

#[derive(Debug, Clone)]
pub struct RenderTree {
    pub tag: String,
    pub attrs: HtmlAttrs,
    pub children: Vec<RenderChild>,
}

fn tree(tag: &str, attrs: HtmlAttrs, children: Vec<RenderChild>) -> RenderTree {
    RenderTree { tag: tag.to_string(), attrs, children }
}

fn s(value: &str) -> HtmlVal {
    HtmlVal::Str(value.to_string())
}

/// The `<colgroup>` a table renders with, and the width it takes from its cells.
fn table_columns(node: Option<&DocNode>) -> (RenderTree, String) {
    let row = node.and_then(|n| n.content.as_ref()).and_then(|c| c.first());
    let mut total_width = 0.0f64;
    let mut fixed_width = true;
    let mut cols: Vec<RenderChild> = Vec::new();

    if let Some(row) = row {
        for cell in row.content.iter().flatten() {
            let colspan_raw = cell
                .attrs
                .as_ref()
                .and_then(|a| a.get("colspan"))
                .map(wire::value_to_number)
                .unwrap_or(1.0);
            let colspan = if colspan_raw.is_nan() || colspan_raw == 0.0 { 1.0 } else { colspan_raw };
            let colwidth = cell.attrs.as_ref().and_then(|a| a.get("colwidth")).and_then(|c| c.as_array());
            let mut span = 0.0;
            while span < colspan {
                let width = colwidth
                    .and_then(|w| w.get(span as usize))
                    .map(wire::value_to_number)
                    .unwrap_or(0.0);
                let has_width = !(width.is_nan() || width == 0.0);
                total_width += if has_width { width } else { CELL_MIN_WIDTH };
                if !has_width {
                    fixed_width = false;
                }
                let style = if has_width {
                    format!("width: {}px", wire::number_to_string(width.max(CELL_MIN_WIDTH)))
                } else {
                    format!("min-width: {}px", wire::number_to_string(CELL_MIN_WIDTH))
                };
                cols.push(RenderChild::Tree(tree("col", vec![("style".to_string(), HtmlVal::Str(style))], Vec::new())));
                span += 1.0;
            }
        }
    }

    let style = if fixed_width {
        format!("width: {}px", wire::number_to_string(total_width))
    } else {
        format!("min-width: {}px", wire::number_to_string(total_width))
    };
    (tree("colgroup", Vec::new(), cols), style)
}

/// The render tree of a node or mark. `attrs` are its own attributes (defaults
/// filled in), `html` those attributes already rendered, `node` the node itself
/// for the renderers that read its content (tables).
pub fn render_spec(
    spec: &Spec,
    attrs: &Attrs,
    html: &HtmlAttrs,
    node: Option<&DocNode>,
) -> RenderTree {
    let null = Value::Null;
    let get = |name: &str| attrs.get(name).unwrap_or(&null);
    let hole = || vec![RenderChild::Hole];

    match spec.name {
        "link" => {
            let mut a: HtmlAttrs = vec![
                ("target".to_string(), s("_blank")),
                ("rel".to_string(), s("noopener noreferrer nofollow")),
            ];
            html_spread(&mut a, html);
            tree("a", a, hole())
        }
        "bold" => tree("strong", html.clone(), hole()),
        "italic" => tree("em", html.clone(), hole()),
        "strike" => tree("s", html.clone(), hole()),
        "commentAnchor" => {
            let mut a = html.clone();
            html_set(&mut a, "class", s("comment-anchor"));
            tree("span", a, hole())
        }
        "heading" => {
            let level = wire::value_to_number(get("level"));
            let resolved = if HEADING_LEVELS.iter().any(|l| *l as f64 == level) {
                level as i64
            } else {
                HEADING_LEVELS[0]
            };
            tree(&format!("h{}", resolved), html.clone(), hole())
        }
        "codeBlock" => {
            let language = get("language");
            let code_attrs: HtmlAttrs = if wire::truthy(language) {
                vec![("class".to_string(), HtmlVal::Str(format!("language-{}", wire::value_to_string(language))))]
            } else {
                Vec::new()
            };
            tree(
                "pre",
                html.clone(),
                vec![RenderChild::Tree(tree("code", code_attrs, hole()))],
            )
        }
        "taskList" => {
            let mut a: HtmlAttrs = vec![("data-type".to_string(), s("taskList"))];
            html_spread(&mut a, html);
            tree("ul", a, hole())
        }
        "taskItem" => {
            let mut a: HtmlAttrs = vec![("data-type".to_string(), s("taskItem"))];
            html_spread(&mut a, html);
            let mut input_attrs: HtmlAttrs = vec![("type".to_string(), s("checkbox"))];
            if wire::truthy(get("checked")) {
                input_attrs.push(("checked".to_string(), s("")));
            }
            tree(
                "li",
                a,
                vec![
                    RenderChild::Tree(tree(
                        "label",
                        vec![("contenteditable".to_string(), s("false"))],
                        vec![RenderChild::Tree(tree("input", input_attrs, Vec::new()))],
                    )),
                    RenderChild::Tree(tree("div", Vec::new(), hole())),
                ],
            )
        }
        "table" => {
            let (colgroup, style) = table_columns(node);
            let mut a = html.clone();
            html_set(&mut a, "style", HtmlVal::Str(style));
            tree(
                "table",
                a,
                vec![
                    RenderChild::Tree(colgroup),
                    RenderChild::Tree(tree("tbody", Vec::new(), hole())),
                ],
            )
        }
        "video" => {
            let mut a: HtmlAttrs = vec![("controls".to_string(), s(""))];
            html_spread(&mut a, html);
            tree("video", a, Vec::new())
        }
        "figmaEmbed" => {
            let url = get("url");
            let text = if url.is_null() { String::new() } else { wire::value_to_string(url) };
            tree("figma-embed", html.clone(), vec![RenderChild::Text(text)])
        }
        "columnLayout" => {
            let mut a = html.clone();
            html_set(&mut a, "data-type", s("column-layout"));
            tree("div", a, hole())
        }
        "columnItem" => {
            let mut a = html.clone();
            html_set(&mut a, "data-type", s("column-item"));
            tree("div", a, hole())
        }
        "datePicker" => {
            let value = get("data-date");
            let date = if value.is_null() { time::today_iso() } else { wire::value_to_string(value) };
            tree("date-picker", html.clone(), vec![RenderChild::Text(format_date(&date))])
        }
        "documentMention" => {
            let mut a = html.clone();
            html_set(&mut a, "contenteditable", s("false"));
            let label = get("label");
            let shown = if wire::truthy(label) { wire::value_to_string(label) } else { wire::value_to_string(get("documentId")) };
            tree("document-mention", a, vec![RenderChild::Text(format!("@{}", shown))])
        }
        "mention" => {
            let id = get("id");
            let label = get("label");
            let shown = if wire::truthy(label) { wire::value_to_string(label) } else { wire::value_to_string(id) };
            tree(
                "user-mention",
                vec![("email".to_string(), html_val(id))],
                vec![RenderChild::Text(format!("@{}", shown))],
            )
        }
        _ => {
            // `defaultRender`: the first matcher's tag, content only when the
            // spec has any (marks always wrap).
            let tag = spec
                .matchers
                .first()
                .map(|m| m.tag.clone())
                .unwrap_or_else(|| spec.name.to_string());
            let has_content = spec.kind == SpecKind::Mark || spec.content.is_some();
            RenderTree {
                tag,
                attrs: html.clone(),
                children: if has_content { hole() } else { Vec::new() },
            }
        }
    }
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

fn a(name: &'static str, default: AttrDefault, kind: AttrKind) -> AttrSpec {
    AttrSpec { name, default, kind, rendered: true }
}

fn hidden(name: &'static str, default: AttrDefault) -> AttrSpec {
    AttrSpec { name, default, kind: AttrKind::Hidden, rendered: false }
}

fn m(tag: &str) -> Matcher {
    Matcher {
        tag: tag.to_string(),
        has: Vec::new(),
        without: None,
        guard: None,
        attrs: None,
        priority: 50,
    }
}

fn m_has(tag: &str, has: Vec<(&'static str, Has)>) -> Matcher {
    let mut matcher = m(tag);
    matcher.has = has;
    matcher
}

fn style_matcher(property: &'static str, value: &'static str) -> StyleMatcher {
    StyleMatcher { property, value }
}

fn indent_attr() -> AttrSpec {
    a("indent", AttrDefault::Int(0), AttrKind::Indent)
}

fn text_align_attr() -> AttrSpec {
    a("textAlign", AttrDefault::Str(""), AttrKind::TextAlign)
}

fn resizable_attrs() -> Vec<AttrSpec> {
    vec![
        a("width", AttrDefault::Null, AttrKind::Width),
        a("height", AttrDefault::Null, AttrKind::Height),
        a("display", AttrDefault::Null, AttrKind::Display),
    ]
}

fn span_attr(attribute: &'static str) -> AttrSpec {
    a(attribute, AttrDefault::Int(1), AttrKind::Span(attribute))
}

fn data_attr(name: &'static str, attribute: &'static str, fallback: AttrDefault) -> AttrSpec {
    a(name, fallback, AttrKind::Data(attribute))
}

fn build_marks() -> Vec<Spec> {
    vec![
        Spec {
            name: "link",
            kind: SpecKind::Mark,
            attrs: vec![
                a("href", AttrDefault::Null, AttrKind::Plain),
                a("target", AttrDefault::Str("_blank"), AttrKind::Plain),
                a("rel", AttrDefault::Str("noopener noreferrer nofollow"), AttrKind::Plain),
            ],
            matchers: vec![{
                let mut matcher = m_has("a", vec![("href", Has::Present)]);
                matcher.without = Some(Without {
                    attr: "href",
                    starts_with: None,
                    contains: Some("javascript:"),
                });
                matcher
            }],
            ..Spec::base()
        },
        Spec {
            name: "ticketLink",
            kind: SpecKind::Mark,
            attrs: vec![
                data_attr("ticketId", "data-ticket-id", AttrDefault::Null),
                a("connectionLabel", AttrDefault::Null, AttrKind::TicketConnectionLabel),
                a("connectionUrl", AttrDefault::Null, AttrKind::TicketConnectionUrl),
                data_attr("connectionId", "data-connection-id", AttrDefault::Null),
            ],
            matchers: vec![m("ticket-link")],
            ..Spec::base()
        },
        Spec {
            name: "bold",
            kind: SpecKind::Mark,
            matchers: vec![m("strong"), {
                let mut matcher = m("b");
                matcher.guard = Some(Guard::BoldB);
                matcher
            }],
            styles: vec![style_matcher("font-weight", "bold"), style_matcher("font-weight", "bolder")],
            ..Spec::base()
        },
        Spec {
            name: "italic",
            kind: SpecKind::Mark,
            matchers: vec![m("em"), {
                let mut matcher = m("i");
                matcher.guard = Some(Guard::ItalicI);
                matcher
            }],
            styles: vec![style_matcher("font-style", "italic")],
            ..Spec::base()
        },
        Spec {
            name: "strike",
            kind: SpecKind::Mark,
            matchers: vec![m("s"), m("del"), m("strike")],
            styles: vec![style_matcher("text-decoration", "line-through")],
            ..Spec::base()
        },
        Spec {
            name: "underline",
            kind: SpecKind::Mark,
            matchers: vec![m("u")],
            styles: vec![style_matcher("text-decoration", "underline")],
            ..Spec::base()
        },
        Spec {
            name: "superscript",
            kind: SpecKind::Mark,
            excludes: Some("superscript subscript"),
            matchers: vec![m("sup")],
            styles: vec![style_matcher("vertical-align", "super")],
            ..Spec::base()
        },
        Spec {
            name: "subscript",
            kind: SpecKind::Mark,
            excludes: Some("subscript superscript"),
            matchers: vec![m("sub")],
            styles: vec![style_matcher("vertical-align", "sub")],
            ..Spec::base()
        },
        Spec {
            name: "textStyle",
            kind: SpecKind::Mark,
            attrs: vec![
                a("backgroundColor", AttrDefault::Null, AttrKind::Style("background-color")),
                a("color", AttrDefault::Null, AttrKind::Style("color")),
            ],
            matchers: vec![m_has("span", vec![("style", Has::Present)])],
            ..Spec::base()
        },
        Spec {
            name: "code",
            kind: SpecKind::Mark,
            excludes: Some("_"),
            matchers: vec![m("code")],
            ..Spec::base()
        },
        Spec {
            name: "commentAnchor",
            kind: SpecKind::Mark,
            attrs: vec![data_attr("commentId", "data-comment-id", AttrDefault::Null)],
            matchers: vec![m_has("span", vec![("data-comment-id", Has::Present)])],
            ..Spec::base()
        },
    ]
}

fn node(name: &'static str) -> Spec {
    Spec { name, kind: SpecKind::Node, ..Spec::base() }
}

fn build_nodes() -> Vec<Spec> {
    let heading_matchers: Vec<Matcher> = HEADING_LEVELS
        .iter()
        .map(|level| {
            let mut matcher = m(&format!("h{}", level));
            matcher.attrs = Some(MatcherAttrs::HeadingLevel(*level));
            matcher
        })
        .collect();

    let cell_common = |bg: bool| -> Vec<AttrSpec> {
        let mut attrs = vec![
            span_attr("colspan"),
            span_attr("rowspan"),
            a("colwidth", AttrDefault::Colwidth, AttrKind::Colwidth),
        ];
        if bg {
            attrs.push(a("backgroundColor", AttrDefault::Null, AttrKind::Style("background-color")));
        }
        attrs.push(data_attr("dataSource", "data-source", AttrDefault::Null));
        attrs.push(a("dataStyle", AttrDefault::Null, AttrKind::SpreadsheetCellStyle));
        attrs
    };

    vec![
        Spec { top_node: true, content: Some("block+"), ..node("doc") },
        Spec { group: Some("inline"), ..node("text") },
        Spec {
            group: Some("block"),
            content: Some("inline*"),
            attrs: vec![indent_attr(), text_align_attr()],
            matchers: vec![m("p")],
            ..node("paragraph")
        },
        Spec {
            group: Some("block"),
            content: Some("inline*"),
            attrs: vec![indent_attr(), text_align_attr(), hidden("level", AttrDefault::Int(1))],
            matchers: heading_matchers,
            ..node("heading")
        },
        Spec {
            group: Some("inline"),
            inline: true,
            matchers: vec![m("br")],
            ..node("hardBreak")
        },
        Spec {
            group: Some("block"),
            content: Some("text*"),
            marks: Some(""),
            verbatim: true,
            attrs: vec![AttrSpec {
                name: "language",
                default: AttrDefault::Null,
                kind: AttrKind::CodeLanguage,
                rendered: false,
            }],
            matchers: vec![m("pre")],
            ..node("codeBlock")
        },
        Spec {
            group: Some("block"),
            content: Some("block+"),
            matchers: vec![m("blockquote")],
            ..node("blockquote")
        },
        Spec { group: Some("block"), matchers: vec![m("hr")], ..node("horizontalRule") },
        Spec {
            group: Some("block list"),
            content: Some("listItem+"),
            matchers: vec![m("ul")],
            ..node("bulletList")
        },
        Spec {
            group: Some("block list"),
            content: Some("listItem+"),
            attrs: vec![a("start", AttrDefault::Int(1), AttrKind::OrderedStart)],
            matchers: vec![m("ol")],
            ..node("orderedList")
        },
        Spec {
            content: Some("paragraph block*"),
            matchers: vec![m("li")],
            ..node("listItem")
        },
        Spec {
            group: Some("block list"),
            content: Some("taskItem+"),
            matchers: vec![{
                let mut matcher = m_has("ul", vec![("data-type", Has::Equals("taskList"))]);
                matcher.priority = 51;
                matcher
            }],
            ..node("taskList")
        },
        Spec {
            content: Some("paragraph (taskList | block)*"),
            attrs: vec![a("checked", AttrDefault::Bool(false), AttrKind::TaskChecked)],
            matchers: vec![{
                let mut matcher = m_has("li", vec![("data-type", Has::Equals("taskItem"))]);
                matcher.priority = 51;
                matcher
            }],
            ..node("taskItem")
        },
        Spec {
            group: Some("block"),
            content: Some("tableRow+"),
            attrs: vec![a("tableKind", AttrDefault::Null, AttrKind::TableKind)],
            matchers: vec![m("table")],
            needs_node: true,
            ..node("table")
        },
        Spec {
            content: Some("(tableCell | tableHeader)*"),
            attrs: vec![a("dataHeight", AttrDefault::Null, AttrKind::PixelData("data-height"))],
            matchers: vec![m("tr")],
            ..node("tableRow")
        },
        Spec {
            content: Some("block+"),
            attrs: cell_common(false),
            matchers: vec![m("th")],
            ..node("tableHeader")
        },
        Spec {
            content: Some("block+"),
            attrs: cell_common(true),
            matchers: vec![m("td")],
            ..node("tableCell")
        },
        Spec {
            group: Some("block"),
            attrs: {
                let mut attrs = vec![
                    a("src", AttrDefault::Null, AttrKind::Plain),
                    a("alt", AttrDefault::Null, AttrKind::Plain),
                    a("title", AttrDefault::Null, AttrKind::Plain),
                ];
                attrs.extend(resizable_attrs());
                attrs
            },
            // `data:` sources are deliberately not parsed.
            matchers: vec![{
                let mut matcher = m_has("img", vec![("src", Has::Present)]);
                matcher.without = Some(Without { attr: "src", starts_with: Some("data:"), contains: None });
                matcher
            }],
            ..node("image")
        },
        Spec {
            group: Some("block"),
            atom: true,
            attrs: {
                let mut attrs = vec![a("src", AttrDefault::Null, AttrKind::Plain)];
                attrs.extend(resizable_attrs());
                attrs
            },
            matchers: vec![m_has("video", vec![("src", Has::Present)])],
            ..node("video")
        },
        Spec {
            group: Some("block"),
            atom: true,
            attrs: vec![
                a("src", AttrDefault::Null, AttrKind::Plain),
                a("filename", AttrDefault::Str("file"), AttrKind::Plain),
            ],
            matchers: vec![m("file-attachment")],
            ..node("fileAttachment")
        },
        Spec {
            group: Some("block"),
            atom: true,
            attrs: {
                let mut attrs = vec![data_attr("url", "data-figma-url", AttrDefault::Null)];
                attrs.extend(resizable_attrs());
                attrs
            },
            matchers: vec![m_has("figma-embed", vec![("data-figma-url", Has::Present)])],
            ..node("figmaEmbed")
        },
        Spec {
            group: Some("block"),
            atom: true,
            attrs: vec![
                data_attr("extensionId", "data-extension-id", AttrDefault::Null),
                data_attr("routePath", "data-route-path", AttrDefault::Null),
            ],
            matchers: vec![m_has("extension-view-block", vec![("data-extension-id", Has::Present)])],
            ..node("extensionView")
        },
        Spec {
            group: Some("block"),
            content: Some("columnItem+"),
            attrs: vec![a("columns", AttrDefault::Int(2), AttrKind::Columns)],
            matchers: vec![m_has("div", vec![("data-type", Has::Equals("column-layout"))])],
            ..node("columnLayout")
        },
        Spec {
            content: Some("block+"),
            matchers: vec![m_has("div", vec![("data-type", Has::Equals("column-item"))])],
            ..node("columnItem")
        },
        Spec {
            group: Some("block"),
            atom: true,
            attrs: vec![
                data_attr("blockType", "data-block", AttrDefault::Str("html")),
                a("props", AttrDefault::Null, AttrKind::BlockProps),
            ],
            matchers: vec![m("vektor-block")],
            ..node("customBlock")
        },
        Spec {
            group: Some("inline"),
            inline: true,
            atom: true,
            attrs: vec![a("data-date", AttrDefault::Today, AttrKind::DatePicker)],
            matchers: vec![m("date-picker")],
            ..node("datePicker")
        },
        Spec {
            group: Some("inline"),
            inline: true,
            atom: true,
            attrs: vec![
                data_attr("documentId", "data-document-id", AttrDefault::Str("")),
                a("label", AttrDefault::Str(""), AttrKind::MentionLabel),
                data_attr("href", "data-href", AttrDefault::Str("")),
            ],
            matchers: vec![m("document-mention")],
            ..node("documentMention")
        },
        Spec {
            group: Some("inline"),
            inline: true,
            atom: true,
            attrs: vec![hidden("id", AttrDefault::Null), hidden("label", AttrDefault::Null)],
            matchers: vec![{
                let mut matcher = m("user-mention");
                matcher.attrs = Some(MatcherAttrs::UserMention);
                matcher
            }],
            ..node("mention")
        },
    ]
}

/// Every spec, marks first (their order is the order a mark set is kept in).
pub fn specs() -> &'static [Spec] {
    static SPECS: OnceLock<Vec<Spec>> = OnceLock::new();
    SPECS.get_or_init(|| {
        let mut all = build_marks();
        all.extend(build_nodes());
        all
    })
}

fn by_name() -> &'static HashMap<&'static str, usize> {
    static INDEX: OnceLock<HashMap<&'static str, usize>> = OnceLock::new();
    INDEX.get_or_init(|| {
        let mut map = HashMap::new();
        for (index, spec) in specs().iter().enumerate() {
            map.insert(spec.name, index);
        }
        map
    })
}

pub fn spec_for(name: &str) -> Option<&'static Spec> {
    by_name().get(name).map(|index| &specs()[*index])
}

pub fn node_spec(name: &str) -> Option<&'static Spec> {
    spec_for(name).filter(|spec| spec.kind == SpecKind::Node)
}

pub fn mark_spec(name: &str) -> Option<&'static Spec> {
    spec_for(name).filter(|spec| spec.kind == SpecKind::Mark)
}

fn groups() -> &'static HashMap<String, Vec<&'static str>> {
    static GROUPS: OnceLock<HashMap<String, Vec<&'static str>>> = OnceLock::new();
    GROUPS.get_or_init(|| {
        let mut map: HashMap<String, Vec<&'static str>> = HashMap::new();
        for spec in specs() {
            if spec.kind != SpecKind::Node {
                continue;
            }
            if let Some(group) = spec.group {
                for name in group.split_whitespace() {
                    map.entry(name.to_string()).or_default().push(spec.name);
                }
            }
        }
        map
    })
}

/// Every node that names `name` in its `group` field, e.g. `block`, `inline`.
pub fn group_members(name: &str) -> Vec<&'static str> {
    groups().get(name).cloned().unwrap_or_default()
}

/// Node types carrying a given attribute.
pub fn nodes_with_attr(attr: &str) -> Vec<&'static str> {
    specs()
        .iter()
        .filter(|spec| spec.kind == SpecKind::Node && spec.attrs.iter().any(|a| a.name == attr))
        .map(|spec| spec.name)
        .collect()
}

/// Rank of a mark in the table, which is the order a mark set is kept in.
pub fn mark_rank(name: &str) -> usize {
    specs()
        .iter()
        .filter(|spec| spec.kind == SpecKind::Mark)
        .position(|spec| spec.name == name)
        .unwrap_or(usize::MAX)
}

/// The concatenated text of a node's subtree.
pub fn text_of(node: Option<&DocNode>) -> String {
    match node {
        None => String::new(),
        Some(n) => {
            if let Some(text) = &n.text {
                return text.clone();
            }
            let mut out = String::new();
            for child in n.content.iter().flatten() {
                out.push_str(&text_of(Some(child)));
            }
            out
        }
    }
}

// ---------------------------------------------------------------------------
// The catch-all for markup the schema has no node for
// ---------------------------------------------------------------------------

/// Elements with no node of their own; their complete source is kept verbatim
/// in an "html" `customBlock`. Any custom element (a tag containing `-`) that
/// no spec claims is treated the same way.
pub const HTML_BLOCK_TAGS: &[&str] = &[
    "address", "article", "aside", "audio", "canvas", "dd", "details", "dialog", "div", "dl",
    "embed", "fieldset", "figcaption", "figure", "footer", "form", "header", "hgroup", "iframe",
    "main", "menu", "nav", "noscript", "object", "output", "picture", "section", "svg",
    "template", "video", "",
];

/// Content-holding elements the schema understands.
pub const CONTENT_CONTAINER_TAGS: &[&str] = &["ul", "ol", "li", "blockquote", "table", "thead", "tbody", "tfoot", "tr", "td", "th"];

/// Elements whose contents are never document content.
pub const IGNORED_TAGS: &[&str] = &["head", "noscript", "object", "script", "style", "title"];

pub fn is_html_block_tag(tag: &str) -> bool {
    (!tag.is_empty() && HTML_BLOCK_TAGS.contains(&tag)) || tag.contains('-')
}

pub fn is_content_container_tag(tag: &str) -> bool {
    CONTENT_CONTAINER_TAGS.contains(&tag)
}

pub fn is_ignored_tag(tag: &str) -> bool {
    IGNORED_TAGS.contains(&tag)
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

pub struct ResolvedMatcher {
    pub spec: &'static Spec,
    pub matcher: &'static Matcher,
}

/// Every matcher across the table, most specific first: rule priority
/// descending, marks before nodes at equal priority, declaration order within
/// that (the sort is stable, as in JS).
pub fn matchers() -> &'static [ResolvedMatcher] {
    static MATCHERS: OnceLock<Vec<ResolvedMatcher>> = OnceLock::new();
    MATCHERS.get_or_init(|| {
        let mut all: Vec<ResolvedMatcher> = Vec::new();
        for spec in specs() {
            for matcher in &spec.matchers {
                all.push(ResolvedMatcher { spec, matcher });
            }
        }
        all.sort_by(|x, y| y.matcher.priority.cmp(&x.matcher.priority));
        all
    })
}

/// Marks implied by an element's inline style rather than by its tag.
pub fn style_matchers() -> Vec<(&'static Spec, &'static StyleMatcher)> {
    let mut out = Vec::new();
    for spec in specs() {
        if spec.kind != SpecKind::Mark {
            continue;
        }
        for style in &spec.styles {
            out.push((spec, style));
        }
    }
    out
}

/// The full attribute set of a node or mark, defaults filled in.
pub fn default_attrs(spec: &Spec) -> Attrs {
    let mut attrs = Attrs::new();
    for attr in &spec.attrs {
        attrs.insert(attr.name.to_string(), attr_default(&attr.default));
    }
    attrs
}

/// Does `matcher` accept this element?
pub fn matches(matcher: &Matcher, el: &dyn SpecElement) -> bool {
    if matcher.tag != el.tag() {
        return false;
    }
    for (name, expected) in &matcher.has {
        let actual = match el.attr(name) {
            Some(actual) => actual,
            None => return false,
        };
        if let Has::Equals(value) = expected {
            if actual != *value {
                return false;
            }
        }
    }
    if let Some(without) = &matcher.without {
        let actual = el.attr(without.attr).unwrap_or_default();
        if let Some(prefix) = without.starts_with {
            if actual.starts_with(prefix) {
                return false;
            }
        }
        if let Some(needle) = without.contains {
            if actual.contains(needle) {
                return false;
            }
        }
    }
    match matcher.guard {
        None => true,
        Some(Guard::BoldB) => el.style("font-weight") != "normal",
        Some(Guard::ItalicI) => el.style("font-style") != "normal",
    }
}

/// Attributes a matcher derives from the element itself.
pub fn matcher_attrs(matcher: &Matcher, el: &dyn SpecElement) -> Option<Attrs> {
    match matcher.attrs? {
        MatcherAttrs::HeadingLevel(level) => {
            let mut attrs = Attrs::new();
            attrs.insert("level".to_string(), Value::from(level));
            Some(attrs)
        }
        MatcherAttrs::UserMention => {
            let email = el.attr("email");
            let text = el.text();
            let label = match text.find('@') {
                Some(index) => format!("{}{}", &text[..index], &text[index + 1..]),
                None => text,
            };
            let label_value = if label.is_empty() {
                email.clone().map(Value::String).unwrap_or(Value::Null)
            } else {
                Value::String(label)
            };
            let mut attrs = Attrs::new();
            attrs.insert("id".to_string(), email.map(Value::String).unwrap_or(Value::Null));
            attrs.insert("label".to_string(), label_value);
            Some(attrs)
        }
    }
}

// ---------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------

/// Marks `name` cannot coexist with, resolved through `_`.
pub fn excluded_marks(name: &str) -> HashSet<String> {
    let spec = match mark_spec(name) {
        Some(spec) => spec,
        None => return HashSet::new(),
    };
    match spec.excludes {
        None => {
            let mut set = HashSet::new();
            set.insert(name.to_string());
            set
        }
        Some("_") => specs()
            .iter()
            .filter(|s| s.kind == SpecKind::Mark)
            .map(|s| s.name.to_string())
            .collect(),
        Some(expression) => expression
            .split_whitespace()
            .filter(|part| !part.is_empty())
            .map(|part| part.to_string())
            .collect(),
    }
}

/// Adds a mark to a set the way ProseMirror does: a mark excluded by one already
/// present is dropped, and marks it excludes are removed. The result stays
/// sorted by `mark_rank`.
pub fn add_mark(marks: &[DocMark], mark: DocMark) -> Vec<DocMark> {
    for existing in marks {
        if existing.ty == mark.ty {
            return marks.to_vec();
        }
        if excluded_marks(&existing.ty).contains(&mark.ty) {
            return marks.to_vec();
        }
    }
    let excluded = excluded_marks(&mark.ty);
    let mut next: Vec<DocMark> = marks
        .iter()
        .filter(|existing| !excluded.contains(&existing.ty))
        .cloned()
        .collect();
    next.push(mark);
    next.sort_by_key(|mark| mark_rank(&mark.ty));
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_mark_excludes_itself() {
        for spec in specs().iter().filter(|s| s.kind == SpecKind::Mark) {
            let self_excluding = match spec.excludes {
                None | Some("_") => true,
                Some(e) => e.split_whitespace().any(|n| n == spec.name),
            };
            assert!(self_excluding, "{}", spec.name);
        }
    }

    #[test]
    fn task_matchers_outrank_plain_lists() {
        let ul: Vec<&str> = matchers()
            .iter()
            .filter(|r| r.matcher.tag == "ul")
            .map(|r| r.spec.name)
            .collect();
        assert_eq!(ul, vec!["taskList", "bulletList"]);
    }

    #[test]
    fn present_mark_wins_over_one_it_excludes() {
        // As in TS `addMark`: an existing mark that excludes the new one keeps it out.
        let marks = add_mark(
            &[DocMark { ty: "subscript".to_string(), attrs: None }],
            DocMark { ty: "superscript".to_string(), attrs: None },
        );
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].ty, "subscript");
    }

    #[test]
    fn number_prefixes_and_dates() {
        assert_eq!(wire::parse_float_prefix("4em"), 4.0);
        assert_eq!(wire::parse_float_prefix(" -3.5px"), -3.5);
        assert!(wire::parse_float_prefix("em").is_nan());
        assert_eq!(wire::parse_int_prefix("12abc"), 12.0);
        assert!(wire::parse_int_prefix("nope").is_nan());
        assert_eq!(format_date("2020-01-02"), "2 January 2020");
    }
}
