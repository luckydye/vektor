//! Series filters in the query language (`docs/query-language.md`). Strict: a
//! term that does not parse, or free text, refuses the whole filter.
//! Port of `server/src/series/filter.ts`.


use regex::Regex;

use crate::search::query::{parse_query_language, QueryClauseBody, QueryValue};
use crate::series::limits::input_error;
use crate::series::predicates::{CompareOp, Scalar, SeriesPredicate};
use crate::Result;

fn number_re() -> &'static Regex {
    crate::static_regex!(r"^-?[0-9]+(\.[0-9]+)?$")
}

/// Quoted values stay strings; bare numeric ones are compared as numbers.
fn typed(value: &QueryValue) -> Scalar {
    if !value.quoted && number_re().is_match(&value.text) {
        if let Ok(number) = value.text.parse::<f64>() {
            return Scalar::Num(number);
        }
    }
    Scalar::Str(value.text.clone())
}

pub fn parse_series_filter(text: &str) -> Result<Vec<SeriesPredicate>> {
    let parsed = parse_query_language(text);
    if let Some(problem) = parsed.problems.first() {
        return Err(input_error(problem.clone()));
    }
    if !parsed.text.is_empty() {
        return Err(input_error(format!("\"{}\" is not a key:value term", parsed.text)));
    }
    let mut predicates = Vec::with_capacity(parsed.clauses.len());
    for clause in &parsed.clauses {
        let column = clause.key.clone();
        let compare = |op: CompareOp, value: &QueryValue| SeriesPredicate::Compare {
            column: column.clone(),
            op,
            value: typed(value),
        };
        predicates.push(match &clause.body {
            QueryClauseBody::Exists => SeriesPredicate::Exists { column: column.clone() },
            QueryClauseBody::Contains(value) => {
                SeriesPredicate::Contains { column: column.clone(), value: value.clone() }
            }
            QueryClauseBody::In(values) => SeriesPredicate::In {
                column: column.clone(),
                value: values.iter().map(typed).collect(),
            },
            QueryClauseBody::Eq(v) => compare(CompareOp::Eq, v),
            QueryClauseBody::Ne(v) => compare(CompareOp::Ne, v),
            QueryClauseBody::Gt(v) => compare(CompareOp::Gt, v),
            QueryClauseBody::Gte(v) => compare(CompareOp::Gte, v),
            QueryClauseBody::Lt(v) => compare(CompareOp::Lt, v),
            QueryClauseBody::Lte(v) => compare(CompareOp::Lte, v),
        });
    }
    Ok(predicates)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_typed_terms() {
        let predicates = parse_series_filter(r#"temp:>20.5 name:"12" kind:a,b host:*"#).unwrap();
        assert_eq!(
            predicates[0],
            SeriesPredicate::Compare {
                column: "temp".into(),
                op: CompareOp::Gt,
                value: Scalar::Num(20.5)
            }
        );
        assert_eq!(
            predicates[1],
            SeriesPredicate::Compare {
                column: "name".into(),
                op: CompareOp::Eq,
                value: Scalar::Str("12".into())
            }
        );
        assert!(matches!(&predicates[2], SeriesPredicate::In { value, .. } if value.len() == 2));
        assert_eq!(predicates[3], SeriesPredicate::Exists { column: "host".into() });
    }

    #[test]
    fn refuses_free_text_and_problems() {
        assert!(parse_series_filter("hello").is_err());
        assert!(parse_series_filter("a:").is_err());
        assert!(parse_series_filter("").unwrap().is_empty());
    }
}
