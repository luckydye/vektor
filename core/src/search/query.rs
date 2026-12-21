
use regex::Regex;

use crate::wire;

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

#[derive(Debug, Clone)]
pub struct ParsedQueryLanguage {
    pub clauses: Vec<QueryClause>,
    pub text: String,
    pub problems: Vec<String>,
}

fn term_re() -> &'static Regex {
    crate::static_regex!(r"(?s)^(-?)([A-Za-z_][A-Za-z0-9_.-]*):(>=|<=|>|<)?(.*)$")
}

fn split_values_re() -> &'static Regex {
    crate::static_regex!(r#""[^"]*"?|[^,]+"#)
}

fn words(raw: &str) -> Vec<&str> {
    let mut found: Vec<&str> = Vec::new();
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
        found.push(&raw[start..end]);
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

pub fn parse_query_language(raw: &str) -> ParsedQueryLanguage {
    let mut clauses: Vec<QueryClause> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let mut text_words: Vec<&str> = Vec::new();

    for word in words(raw) {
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
        if rest.starts_with("//") {
            text_words.push(word);
            continue;
        }

        let result = read_term(word, negate == "-", comparison, rest);
        match result {
            TermResult::Clause(body) => clauses.push(QueryClause {
                term: word.to_string(),
                key: key.to_string(),
                body,
            }),
            TermResult::Problem(problem) => problems.push(problem),
        }
    }

    ParsedQueryLanguage { clauses, text: text_words.join(" "), problems }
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
}
