//! Port of `server/src/documents/schema/normalize.ts`.
//!
//! Content-model enforcement. The editor's Yjs sync plugin silently deletes
//! schema-invalid content, so everything the server writes is made valid here
//! first. The rules fall out of the `content` expressions in the spec table.

use super::render::mark_survives_serialization;
use super::specs::{
    add_mark, default_attrs, group_members, mark_spec, node_spec, Attrs,
    DocMark, DocNode, Spec, HEADING_LEVELS,
};
use crate::wire;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

// ---------------------------------------------------------------------------
// Content expressions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Term {
    /// Node names this term accepts, groups already expanded.
    pub options: Vec<String>,
    pub min: usize,
    pub max: usize,
}

fn term_regex() -> &'static Regex {
    crate::static_regex!(r"\([^)]*\)[+*?]?|[^\s()]+")
}

/// Parses the subset of ProseMirror content expressions the schema uses: a
/// sequence of terms, each a node name or a `(a | b)` choice, optionally
/// quantified with `+`, `*` or `?`.
pub fn content_terms(expression: Option<&str>) -> Arc<Vec<Term>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<Vec<Term>>>>> = OnceLock::new();
    let expression = match expression {
        Some(e) if !e.is_empty() => e,
        _ => return Arc::new(Vec::new()),
    };
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(expression) {
            return hit.clone();
        }
    }

    let mut terms: Vec<Term> = Vec::new();
    for found in term_regex().find_iter(expression) {
        let token = found.as_str();
        let last = token.chars().last().unwrap_or(' ');
        let quantifier = if matches!(last, '+' | '*' | '?') { Some(last) } else { None };
        let mut body = if quantifier.is_some() { &token[..token.len() - 1] } else { token };
        body = body.strip_prefix('(').unwrap_or(body);
        body = body.strip_suffix(')').unwrap_or(body);
        let mut options: Vec<String> = Vec::new();
        for name in body.split('|').map(|n| n.trim()).filter(|n| !n.is_empty()) {
            if node_spec(name).is_some() {
                options.push(name.to_string());
            } else {
                for member in group_members(name) {
                    options.push(member.to_string());
                }
            }
        }
        terms.push(Term {
            options,
            min: if matches!(quantifier, Some('*') | Some('?')) { 0 } else { 1 },
            max: if matches!(quantifier, Some('+') | Some('*')) { usize::MAX } else { 1 },
        });
    }

    let arc = Arc::new(terms);
    if let Ok(mut guard) = cache.lock() {
        guard.insert(expression.to_string(), arc.clone());
    }
    arc
}

fn accepts(terms: &[Term], name: &str) -> bool {
    terms.iter().any(|term| term.options.iter().any(|o| o == name))
}

// ---------------------------------------------------------------------------
// Building valid nodes out of thin air
// ---------------------------------------------------------------------------

fn preferred_option(options: &[String]) -> Option<String> {
    if options.iter().any(|o| o == "paragraph") {
        Some("paragraph".to_string())
    } else {
        options.first().cloned()
    }
}

/// An empty, valid instance of `name`: its required content filled in too.
fn empty_node(name: &str, depth: usize) -> Option<DocNode> {
    let spec = node_spec(name)?;
    if depth > 4 {
        return None;
    }
    let mut node = DocNode::new(name);
    let attrs = default_attrs(spec);
    if !attrs.is_empty() {
        node.attrs = Some(attrs);
    }
    let mut content: Vec<DocNode> = Vec::new();
    let terms = content_terms(spec.content);
    for term in terms.iter() {
        for _ in 0..term.min {
            let child = preferred_option(&term.options).and_then(|o| empty_node(&o, depth + 1));
            if let Some(child) = child {
                content.push(child);
            }
        }
    }
    if !content.is_empty() {
        node.content = Some(content);
    }
    Some(node)
}

/// The shortest chain of wrapper nodes that lets `name` sit inside one of
/// `options` (ProseMirror's `findWrapping`, bounded to the depths this schema needs).
fn find_wrapping(options: &[String], name: &str) -> Option<Vec<String>> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut frontier: Vec<Vec<String>> = options.iter().map(|o| vec![o.clone()]).collect();

    let mut depth = 0;
    while depth < 3 && !frontier.is_empty() {
        let mut next: Vec<Vec<String>> = Vec::new();
        for chain in &frontier {
            let candidate = match chain.last() {
                Some(c) => c.clone(),
                None => continue,
            };
            if seen.contains(&candidate) {
                continue;
            }
            seen.insert(candidate.clone());

            let spec = match node_spec(&candidate) {
                Some(spec) if spec.content.is_some() => spec,
                _ => continue,
            };
            let terms = content_terms(spec.content);
            if accepts(&terms, name) {
                return Some(chain.clone());
            }
            if let Some(first) = terms.first() {
                for option in &first.options {
                    let mut extended = chain.clone();
                    extended.push(option.clone());
                    next.push(extended);
                }
            }
        }
        frontier = next;
        depth += 1;
    }
    None
}

// ---------------------------------------------------------------------------
// Fitting children to a content expression
// ---------------------------------------------------------------------------

struct Fit<'a> {
    terms: &'a [Term],
    out: Vec<DocNode>,
    index: usize,
    used: usize,
}

impl<'a> Fit<'a> {
    /// Advances to the term accepting `child`; hands the child back when none can.
    fn place(&mut self, child: DocNode) -> Result<(), DocNode> {
        let mut term = self.index;
        let mut count = self.used;
        while term < self.terms.len() {
            let current = &self.terms[term];
            if count < current.max && current.options.iter().any(|o| *o == child.ty) {
                self.index = term;
                self.used = count + 1;
                self.out.push(child);
                return Ok(());
            }
            if count < current.min {
                return Err(child);
            }
            term += 1;
            count = 0;
        }
        Err(child)
    }

    /// Node types that can still be placed here. A term that has not met its
    /// minimum blocks everything after it.
    fn reachable(&self) -> Vec<String> {
        let mut options: Vec<String> = Vec::new();
        let mut count = self.used;
        for term in self.index..self.terms.len() {
            let current = &self.terms[term];
            if count < current.max {
                options.extend(current.options.iter().cloned());
            }
            if count < current.min {
                break;
            }
            count = 0;
        }
        options
    }
}

/// The innermost node of a wrapper chain `depth` nodes deep.
fn innermost(node: Option<&mut DocNode>, depth: usize) -> Option<&mut DocNode> {
    let mut current = node;
    for _ in 1..depth {
        current = match current {
            Some(n) => n.content.as_mut().and_then(|c| c.first_mut()),
            None => None,
        };
    }
    current
}

fn build_wrapper(chain: &[String], child: DocNode) -> Option<DocNode> {
    let mut node: Option<DocNode> = None;
    let mut child = Some(child);
    for name in chain.iter().rev() {
        let spec = node_spec(name)?;
        let attrs = default_attrs(spec);
        let mut wrapper = DocNode::new(spec.name);
        if !attrs.is_empty() {
            wrapper.attrs = Some(attrs);
        }
        let inner = match node.take() {
            Some(n) => n,
            None => child.take()?,
        };
        wrapper.content = Some(vec![inner]);
        node = Some(wrapper);
    }
    node
}

/// Walks `children` against `terms`, repairing anything that does not fit:
/// wrapping a child that needs a container, filling a required term that
/// nothing matched, and dropping what neither can rescue.
fn fit_content(terms: &[Term], children: Vec<DocNode>, depth: usize) -> Vec<DocNode> {
    if terms.is_empty() {
        return Vec::new();
    }
    let mut fit = Fit { terms, out: Vec::new(), index: 0, used: 0 };
    // Indexes into `fit.out` of wrappers this pass invented; normalized again at the end.
    let mut created: HashSet<usize> = HashSet::new();
    let mut open_chain = String::new();

    for child in children {
        let previous_chain = std::mem::take(&mut open_chain);
        let child = match fit.place(child) {
            Ok(()) => continue,
            Err(child) => child,
        };

        if let Some(wrapping) = find_wrapping(&fit.reachable(), &child.ty) {
            let chain = wrapping.join(">");
            if previous_chain == chain {
                let target = innermost(fit.out.last_mut(), wrapping.len());
                if let Some(target) = target {
                    if let Some(content) = target.content.as_mut() {
                        content.push(child);
                    }
                    open_chain = chain;
                    continue;
                }
            }
            if let Some(wrapper) = build_wrapper(&wrapping, child.clone()) {
                if fit.place(wrapper).is_ok() {
                    created.insert(fit.out.len() - 1);
                    open_chain = chain;
                    continue;
                }
            }
        }

        // The current term is required and nothing matched it: fill it, then retry the child.
        if fit.index < terms.len() {
            let required = &terms[fit.index];
            if fit.used < required.min {
                let filler = preferred_option(&required.options);
                let node = filler.and_then(|f| empty_node(&f, 0));
                if let Some(node) = node {
                    if fit.place(node).is_ok() {
                        let _ = fit.place(child);
                        continue;
                    }
                }
            }
        }
        // Nothing can hold it: dropped.
    }

    for term in fit.index..terms.len() {
        let current = &terms[term];
        let already = if term == fit.index { fit.used } else { 0 };
        for _ in already..current.min {
            let node = preferred_option(&current.options).and_then(|o| empty_node(&o, 0));
            if let Some(node) = node {
                fit.out.push(node);
            }
        }
    }

    let mut result: Vec<DocNode> = Vec::with_capacity(fit.out.len());
    for (index, node) in fit.out.into_iter().enumerate() {
        if created.contains(&index) {
            let normalized = normalize_node(&node, depth);
            result.push(normalized.unwrap_or(node));
        } else {
            result.push(node);
        }
    }
    result
}

// ---------------------------------------------------------------------------
// Normalizing a tree
// ---------------------------------------------------------------------------

pub fn normalize_document(doc: &DocNode) -> DocNode {
    match normalize_node(doc, 0) {
        Some(n) => n,
        None => {
            let mut fallback = DocNode::new("doc");
            fallback.content = empty_node("paragraph", 0).map(|p| vec![p]);
            fallback
        }
    }
}

pub fn normalize_node(node: &DocNode, depth: usize) -> Option<DocNode> {
    if node.ty == "text" {
        let text = node.text.as_deref().unwrap_or("");
        if text.is_empty() {
            return None;
        }
        let marks = normalize_marks(&node.marks);
        let mut out = node.clone();
        out.marks = marks;
        return Some(out);
    }

    let spec = node_spec(&node.ty)?;
    if depth > 64 {
        return None;
    }

    let mut result = DocNode::new(&node.ty);
    result.attrs = normalize_attrs(spec, &node.attrs);
    if spec.inline {
        result.marks = normalize_marks(&node.marks);
    }

    let terms = content_terms(spec.content);
    if terms.is_empty() {
        return Some(result);
    }

    let mut children: Vec<DocNode> = node
        .content
        .iter()
        .flatten()
        .filter_map(|child| normalize_node(child, depth + 1))
        .collect();

    // A block node inside an inline-only parent has no valid position; keep its
    // inline content rather than dropping the text with it.
    let inline_content = accepts(&terms, "text");
    if inline_content {
        children = children.iter().flat_map(inline_content_of).collect();
    }
    if spec.marks == Some("") {
        children = children.into_iter().map(without_marks).collect();
    }
    if !spec.verbatim {
        children = collapse_whitespace(children, inline_content);
    }

    let content = merge_text(fit_content(&terms, children, depth + 1));
    if !content.is_empty() {
        result.content = Some(content);
    }
    Some(result)
}

/// Drops marks the schema does not know and re-applies the exclusion rules.
fn normalize_marks(marks: &Option<Vec<DocMark>>) -> Option<Vec<DocMark>> {
    let marks = marks.as_ref()?;
    if marks.is_empty() {
        return None;
    }
    let mut set: Vec<DocMark> = Vec::new();
    for mark in marks {
        if mark_spec(&mark.ty).is_some() && mark_survives_serialization(mark) {
            set = add_mark(&set, mark.clone());
        }
    }
    if set.is_empty() { None } else { Some(set) }
}

fn normalize_attrs(spec: &Spec, attrs: &Option<Attrs>) -> Option<Attrs> {
    if spec.attrs.is_empty() {
        return None;
    }
    let mut normalized = default_attrs(spec);
    if let Some(own) = attrs {
        for (k, v) in own {
            normalized.insert(k.clone(), v.clone());
        }
    }
    let keys: Vec<String> = normalized.keys().cloned().collect();
    for key in keys {
        if !spec.attrs.iter().any(|a| a.name == key) {
            normalized.remove(&key);
        }
    }
    if spec.name == "heading" {
        let level = wire::value_to_number(normalized.get("level").unwrap_or(&Value::Null));
        let valid = HEADING_LEVELS.iter().any(|l| *l as f64 == level);
        normalized.insert(
            "level".to_string(),
            if valid { wire::number_value(level) } else { Value::from(HEADING_LEVELS[0]) },
        );
    }
    Some(normalized)
}

/// The inline content of a node, for hoisting it into an inline-only parent.
fn inline_content_of(node: &DocNode) -> Vec<DocNode> {
    if node.ty == "text" {
        return vec![node.clone()];
    }
    if let Some(spec) = node_spec(&node.ty) {
        if spec.inline {
            return vec![node.clone()];
        }
    }
    node.content.iter().flatten().flat_map(inline_content_of).collect()
}

fn without_marks(mut node: DocNode) -> DocNode {
    node.marks = None;
    node
}

fn is_collapsible(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n' | '\u{0C}')
}

/// Collapses whitespace in text the way an HTML parser does: runs become one
/// space, and a leading space is dropped where a text run starts.
fn collapse_whitespace(children: Vec<DocNode>, inline: bool) -> Vec<DocNode> {
    let mut out: Vec<DocNode> = Vec::new();
    for child in children {
        if child.ty != "text" {
            out.push(child);
            continue;
        }
        let raw = child.text.clone().unwrap_or_default();
        let mut text = String::with_capacity(raw.len());
        let mut in_run = false;
        for c in raw.chars() {
            if is_collapsible(c) {
                if !in_run {
                    text.push(' ');
                    in_run = true;
                }
            } else {
                in_run = false;
                text.push(c);
            }
        }
        if text.starts_with(' ') && starts_text_run(out.last(), inline) {
            text.remove(0);
        }
        if !text.is_empty() {
            let mut kept = child;
            kept.text = Some(text);
            out.push(kept);
        }
    }
    out
}

fn starts_text_run(previous: Option<&DocNode>, inline: bool) -> bool {
    let previous = match previous {
        Some(p) => p,
        None => return true,
    };
    if previous.ty == "hardBreak" {
        return true;
    }
    if previous.ty == "text" {
        return previous.text.as_deref().unwrap_or("").ends_with(' ');
    }
    let previous_inline = node_spec(&previous.ty).map(|s| s.inline).unwrap_or(false);
    !inline && !previous_inline
}

/// Merges adjacent text nodes carrying identical marks, as a ProseMirror
/// fragment does (the Y encoder writes one delta per node).
fn merge_text(children: Vec<DocNode>) -> Vec<DocNode> {
    let mut out: Vec<DocNode> = Vec::new();
    for child in children {
        if child.ty == "text" {
            if let Some(previous) = out.last_mut() {
                if previous.ty == "text" && same_marks(&previous.marks, &child.marks) {
                    let mut joined = previous.text.clone().unwrap_or_default();
                    joined.push_str(child.text.as_deref().unwrap_or(""));
                    previous.text = Some(joined);
                    continue;
                }
            }
        }
        out.push(child);
    }
    out.into_iter()
        .filter(|c| c.ty != "text" || !c.text.as_deref().unwrap_or("").is_empty())
        .collect()
}

fn same_marks(a: &Option<Vec<DocMark>>, b: &Option<Vec<DocMark>>) -> bool {
    let empty: Vec<DocMark> = Vec::new();
    let left = a.as_ref().unwrap_or(&empty);
    let right = b.as_ref().unwrap_or(&empty);
    if left.len() != right.len() {
        return false;
    }
    left.iter().zip(right.iter()).all(|(l, r)| {
        l.ty == r.ty
            && serde_json::to_string(&mark_attrs_of(l)).unwrap_or_default()
                == serde_json::to_string(&mark_attrs_of(r)).unwrap_or_default()
    })
}

fn mark_attrs_of(mark: &DocMark) -> Attrs {
    let mut attrs = match mark_spec(&mark.ty) {
        Some(spec) => default_attrs(spec),
        None => Attrs::new(),
    };
    if let Some(own) = &mark.attrs {
        for (k, v) in own {
            attrs.insert(k.clone(), v.clone());
        }
    }
    attrs
}

#[allow(dead_code)]
fn _unused(c: char) -> bool {
    wire::is_whitespace(c)
}
