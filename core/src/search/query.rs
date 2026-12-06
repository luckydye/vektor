//! Parsing the search box: its full-text part and its `key:value` filters.
//! Port of `server/src/search/query.ts`, plus the one query-language parser it
//! sits on (`server/src/utils/queryLanguage.ts`), which `series::filter` shares
//! (nobody else owns `utils/`, so it lives here as `parse_query_language`).

use std::collections::HashSet;

use regex::Regex;

use crate::wire;
use crate::search::documents::{canonical_property_key, PropertyValueFilter};

// ---------------------------------------------------------------------------
// queryLanguage.ts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct QueryValue {
    pub text: String,
    pub quoted: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum QueryClauseBody {
    Eq(QueryValue),
    Ne(QueryValue),
    Gt(QueryValue),
    Gte(QueryValue),
    Lt(QueryValue),
    Lte(QueryValue),
    In(Vec<QueryValue>),
    Contains(String),
    Exists,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueryClause {
    pub term: String,
    pub key: String,
    pub body: QueryClauseBody,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LanguageSegmentKind {
    Text,
    Key,
    Separator,
    Value,
}

/// A stretch of the raw query, in input order; `clause` indexes `clauses`.
#[derive(Debug, Clone, PartialEq)]
pub struct LanguageSegment {
    pub text: String,
    pub kind: LanguageSegmentKind,
    pub clause: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct ParsedQueryLanguage {
    pub clauses: Vec<QueryClause>,
    /// The words that are not terms, whitespace collapsed.
    pub text: String,
    pub segments: Vec<LanguageSegment>,
    /// Why a term was not understood, one entry per term.
    pub problems: Vec<String>,
}

fn term_re() -> &'static Regex {
    crate::static_regex!(r"(?s)^(-?)([A-Za-z_][A-Za-z0-9_.-]*):(>=|<=|>|<)?(.*)$")
}

fn split_values_re() -> &'static Regex {
    crate::static_regex!(r#""[^"]*"?|[^,]+"#)
}

/// Words split on whitespace outside double quotes; an open quote runs to the
/// end. Returns `(text, byte start)`.
fn words(raw: &str) -> Vec<(&str, usize)> {
    let mut found: Vec<(&str, usize)> = Vec::new();
    let mut chars = raw.char_indices().peekable();
    while let Some(&(start, c)) = chars.peek() {
        if wire::is_whitespace(c) {
            chars.next();
            continue;
        }
        let mut quoted = false;
        let mut end = raw.len();
        while let Some(&(index, ch)) = chars.peek() {
            if !quoted && wire::is_whitespace(ch) {
                end = index;
                break;
            }
            if ch == '"' {
                quoted = !quoted;
            }
            chars.next();
        }
        found.push((&raw[start..end], start));
    }
    found
}

fn unquote_value(text: &str) -> QueryValue {
    if !text.starts_with('"') {
        return QueryValue { text: text.to_string(), quoted: false };
    }
    let closed = text.len() > 1 && text.ends_with('"');
    let inner = if closed { &text[1..text.len() - 1] } else { &text[1..] };
    QueryValue { text: inner.to_string(), quoted: true }
}

/// Comma-separated values; commas inside quotes belong to the value.
fn split_values(text: &str) -> Vec<QueryValue> {
    split_values_re().find_iter(text).map(|m| unquote_value(m.as_str())).collect()
}

enum TermResult {
    Clause(QueryClauseBody),
    Problem(String),
}

fn read_term(term: &str, negate: bool, comparison: &str, rest: &str) -> TermResult {
    if rest.is_empty() {
        return TermResult::Problem(format!("\"{}\" has no value", term));
    }
    if rest.matches('"').count() % 2 != 0 {
        return TermResult::Problem(format!("\"{}\" has an unbalanced quote", term));
    }
    if !comparison.is_empty() {
        let mut values = split_values(rest);
        if negate || values.len() != 1 {
            return TermResult::Problem(format!(
                "\"{}\" compares against exactly one value",
                term
            ));
        }
        let value = values.remove(0);
        let body = match comparison {
            ">" => QueryClauseBody::Gt(value),
            ">=" => QueryClauseBody::Gte(value),
            "<" => QueryClauseBody::Lt(value),
            _ => QueryClauseBody::Lte(value),
        };
        return TermResult::Clause(body);
    }
    if rest == "*" {
        if negate {
            return TermResult::Problem(format!(
                "\"{}\": a missing key cannot be matched",
                term
            ));
        }
        return TermResult::Clause(QueryClauseBody::Exists);
    }
    if wire::utf16_len(rest) > 2 && rest.starts_with('*') && rest.ends_with('*') {
        if negate {
            return TermResult::Problem(format!("\"{}\": a contains cannot be negated", term));
        }
        let inner = &rest[1..rest.len() - 1];
        return TermResult::Clause(QueryClauseBody::Contains(unquote_value(inner).text));
    }
    let mut values = split_values(rest);
    if values.is_empty() {
        return TermResult::Problem(format!("\"{}\" has no value", term));
    }
    if values.len() > 1 {
        if negate {
            return TermResult::Problem(format!("\"{}\": a list cannot be negated", term));
        }
        return TermResult::Clause(QueryClauseBody::In(values));
    }
    let first = values.remove(0);
    TermResult::Clause(if negate { QueryClauseBody::Ne(first) } else { QueryClauseBody::Eq(first) })
}

/// The one parser for the query language (`docs/query-language.md`). Lenient:
/// every surface decides which clauses it honours.
pub fn parse_query_language(raw: &str) -> ParsedQueryLanguage {
    let mut clauses: Vec<QueryClause> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let mut segments: Vec<LanguageSegment> = Vec::new();
    let mut text_words: Vec<&str> = Vec::new();
    let mut plain_from: usize = 0;

    for (word, start) in words(raw) {
        let captures = match term_re().captures(word) {
            Some(captures) => captures,
            None => {
                text_words.push(word);
                continue;
            }
        };
        let negate = captures.get(1).map(|m| m.as_str()).unwrap_or("");
        let key = captures.get(2).map(|m| m.as_str()).unwrap_or("");
        let comparison = captures.get(3).map(|m| m.as_str()).unwrap_or("");
        let rest = captures.get(4).map(|m| m.as_str()).unwrap_or("");
        // `https://...` is a word being searched for, not a term on `https`.
        if rest.starts_with("//") {
            text_words.push(word);
            continue;
        }

        if start > plain_from {
            segments.push(LanguageSegment {
                text: raw[plain_from..start].to_string(),
                kind: LanguageSegmentKind::Text,
                clause: None,
            });
        }
        let result = read_term(word, negate == "-", comparison, rest);
        let clause_index = match result {
            TermResult::Clause(body) => {
                let index = clauses.len();
                clauses.push(QueryClause {
                    term: word.to_string(),
                    key: key.to_string(),
                    body,
                });
                Some(index)
            }
            TermResult::Problem(problem) => {
                problems.push(problem);
                None
            }
        };
        segments.push(LanguageSegment {
            text: format!("{}{}", negate, key),
            kind: LanguageSegmentKind::Key,
            clause: clause_index,
        });
        segments.push(LanguageSegment {
            text: format!(":{}", comparison),
            kind: LanguageSegmentKind::Separator,
            clause: clause_index,
        });
        if !rest.is_empty() {
            segments.push(LanguageSegment {
                text: rest.to_string(),
                kind: LanguageSegmentKind::Value,
                clause: clause_index,
            });
        }
        plain_from = start + word.len();
    }
    if raw.len() > plain_from {
        segments.push(LanguageSegment {
            text: raw[plain_from..].to_string(),
            kind: LanguageSegmentKind::Text,
            clause: None,
        });
    }

    ParsedQueryLanguage { clauses, text: text_words.join(" "), segments, problems }
}

// ---------------------------------------------------------------------------
// query.ts
// ---------------------------------------------------------------------------

/// Internal filter keys for the spellings a user types.
use crate::documents::properties::{DATE_FILTER_KEY, DOCUMENT_TYPE_FILTER_KEY};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegmentKind {
    Text,
    Key,
    Separator,
    Value,
    /// A well-formed term search cannot apply yet.
    Unsupported,
}

/// A stretch of the raw query, in input order, for the highlighter to paint.
#[derive(Debug, Clone, PartialEq)]
pub struct QuerySegment {
    pub text: String,
    pub kind: SegmentKind,
}

#[derive(Debug, Clone)]
pub struct ParsedQuery {
    /// What is left once the filter terms are lifted out: the full-text part.
    pub text: String,
    pub filters: Vec<PropertyValueFilter>,
    pub segments: Vec<QuerySegment>,
    /// Terms search cannot apply, e.g. comparisons; shown, never silently dropped.
    pub unsupported: Vec<String>,
}

fn key_alias(canonical: &str) -> Option<&'static str> {
    match canonical {
        "type" => Some(DOCUMENT_TYPE_FILTER_KEY),
        "modified" => Some(DATE_FILTER_KEY),
        _ => None,
    }
}

fn unquote(value: &str) -> String {
    let first = match value.chars().next() {
        Some(c) => c,
        None => return String::new(),
    };
    if first != '"' && first != '\'' {
        return value.to_string();
    }
    let closed = value.len() > 1 && value.ends_with(first);
    let inner = &value[first.len_utf8()..];
    if closed {
        inner[..inner.len() - first.len_utf8()].to_string()
    } else {
        inner.to_string()
    }
}

/// Split a raw search box input into its full-text part and its `key:value`
/// filters, plus the segments the box paints.
///
/// A term with no value yet (`status:`) reads as a filter being typed: painted
/// as one and kept out of the text, but not applied until it has a value.
/// Search applies `key:v` and `key:*`; other terms are painted as unsupported.
pub fn parse_search_query(raw: &str) -> ParsedQuery {
    let parsed = parse_query_language(raw);
    let mut filters: Vec<PropertyValueFilter> = Vec::new();
    let mut unsupported: Vec<usize> = Vec::new();

    for (index, clause) in parsed.clauses.iter().enumerate() {
        let key = match key_alias(&canonical_property_key(&clause.key)) {
            Some(alias) => alias.to_string(),
            None => clause.key.clone(),
        };
        match &clause.body {
            QueryClauseBody::Eq(value) => {
                filters.push(PropertyValueFilter { key, value: Some(value.text.clone()) })
            }
            QueryClauseBody::Exists => filters.push(PropertyValueFilter { key, value: None }),
            _ => unsupported.push(index),
        }
    }

    let segments = parsed
        .segments
        .iter()
        .map(|segment| {
            let is_unsupported = match segment.clause {
                Some(clause) => unsupported.contains(&clause),
                None => false,
            };
            QuerySegment {
                text: segment.text.clone(),
                kind: if is_unsupported {
                    SegmentKind::Unsupported
                } else {
                    match segment.kind {
                        LanguageSegmentKind::Text => SegmentKind::Text,
                        LanguageSegmentKind::Key => SegmentKind::Key,
                        LanguageSegmentKind::Separator => SegmentKind::Separator,
                        LanguageSegmentKind::Value => SegmentKind::Value,
                    }
                },
            }
        })
        .collect();

    let unsupported_terms = unsupported
        .iter()
        .map(|index| parsed.clauses.get(*index).map(|c| c.term.clone()).unwrap_or_default())
        .collect();

    ParsedQuery { text: parsed.text, filters, segments, unsupported: unsupported_terms }
}

/// The word the caret sits in, split at its colon if it has one.
#[derive(Debug, Clone, PartialEq)]
pub struct QueryTerm {
    /// UTF-16 offsets into the raw query, as the TS (and the browser caret) count.
    pub start: usize,
    pub end: usize,
    /// The filter key being typed, or `None` while the word is still plain text.
    pub key: Option<String>,
    /// What has been typed of the value, or of the plain word.
    pub typed: String,
}

fn is_ws_unit(unit: u16) -> bool {
    match char::from_u32(unit as u32) {
        Some(c) => wire::is_whitespace(c),
        None => false,
    }
}

/// The term under the caret (a UTF-16 offset), for completing it. Only the word
/// the caret is in or directly after.
pub fn term_at_caret(raw: &str, caret: usize) -> Option<QueryTerm> {
    let units: Vec<u16> = raw.encode_utf16().collect();
    let caret = caret.min(units.len());
    let mut start = caret;
    while start > 0 && !is_ws_unit(units[start - 1]) {
        start -= 1;
    }
    let mut end = caret;
    while end < units.len() && !is_ws_unit(units[end]) {
        end += 1;
    }
    if end == start {
        return None;
    }

    let word = &units[start..end];
    let colon = word.iter().position(|unit| *unit == b':' as u16);
    match colon {
        None => Some(QueryTerm {
            start,
            end,
            key: None,
            typed: String::from_utf16_lossy(word),
        }),
        Some(colon) => Some(QueryTerm {
            start,
            end,
            key: Some(String::from_utf16_lossy(&word[..colon])),
            typed: unquote(&String::from_utf16_lossy(&word[colon + 1..])),
        }),
    }
}

/// A value goes back into the query quoted only when it has to be.
pub fn format_filter_term(key: &str, value: &str) -> String {
    let needs_quotes = value.chars().any(|c| wire::is_whitespace(c) || c == '"' || c == '\'');
    if needs_quotes {
        format!("{}:\"{}\"", key, value)
    } else {
        format!("{}:{}", key, value)
    }
}

/// The chip filters and the typed ones as one set, duplicates dropped.
pub fn merge_filters(groups: &[Vec<PropertyValueFilter>]) -> Vec<PropertyValueFilter> {
    let mut merged: Vec<PropertyValueFilter> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for filter in groups.iter().flatten() {
        let identity = serde_json::json!([canonical_property_key(&filter.key), filter.value])
            .to_string();
        if !seen.insert(identity) {
            continue;
        }
        merged.push(filter.clone());
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_text_from_terms() {
        let parsed = parse_query_language(r#"hello status:open "a b" https://x.y"#);
        assert_eq!(parsed.text, r#"hello "a b" https://x.y"#);
        assert_eq!(parsed.clauses.len(), 1);
        assert_eq!(parsed.clauses[0].key, "status");
        assert_eq!(
            parsed.clauses[0].body,
            QueryClauseBody::Eq(QueryValue { text: "open".into(), quoted: false })
        );
        assert!(parsed.problems.is_empty());
    }

    #[test]
    fn reads_every_operator() {
        let parsed = parse_query_language(r#"a:>5 b:<=2 c:* d:*mid* e:x,y -f:z g:"q r""#);
        let bodies: Vec<&QueryClauseBody> = parsed.clauses.iter().map(|c| &c.body).collect();
        assert!(matches!(bodies[0], QueryClauseBody::Gt(_)));
        assert!(matches!(bodies[1], QueryClauseBody::Lte(_)));
        assert!(matches!(bodies[2], QueryClauseBody::Exists));
        assert_eq!(bodies[3], &QueryClauseBody::Contains("mid".into()));
        assert!(matches!(bodies[4], QueryClauseBody::In(v) if v.len() == 2));
        assert!(matches!(bodies[5], QueryClauseBody::Ne(_)));
        assert_eq!(
            bodies[6],
            &QueryClauseBody::Eq(QueryValue { text: "q r".into(), quoted: true })
        );
    }

    #[test]
    fn reports_problems() {
        let parsed = parse_query_language(r#"a: -b:* c:"x"#);
        assert_eq!(parsed.problems.len(), 3);
        assert!(parsed.clauses.is_empty());
    }

    #[test]
    fn search_query_lifts_filters_and_aliases_keys() {
        let parsed = parse_search_query("notes type:record modified:today size:>3 tag:*");
        assert_eq!(parsed.text, "notes");
        let keys: Vec<(&str, Option<&str>)> =
            parsed.filters.iter().map(|f| (f.key.as_str(), f.value.as_deref())).collect();
        assert_eq!(
            keys,
            vec![("_type", Some("record")), ("_date", Some("today")), ("tag", None)]
        );
        assert_eq!(parsed.unsupported, vec!["size:>3".to_string()]);
        assert!(parsed.segments.iter().any(|s| s.kind == SegmentKind::Unsupported));
    }

    #[test]
    fn finds_the_term_at_the_caret() {
        let term = term_at_caret("foo status:op bar", 12).unwrap();
        assert_eq!((term.start, term.end), (4, 13));
        assert_eq!(term.key.as_deref(), Some("status"));
        assert_eq!(term.typed, "op");
        assert!(term_at_caret("foo  bar", 4).is_none());
    }

    #[test]
    fn formats_and_merges() {
        assert_eq!(format_filter_term("k", "a b"), "k:\"a b\"");
        assert_eq!(format_filter_term("k", "ab"), "k:ab");
        let a = vec![PropertyValueFilter { key: "Tag".into(), value: Some("x".into()) }];
        let b = vec![
            PropertyValueFilter { key: "tag".into(), value: Some("x".into()) },
            PropertyValueFilter { key: "tag".into(), value: None },
        ];
        assert_eq!(merge_filters(&[a, b]).len(), 2);
    }
}
