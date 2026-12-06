use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::types::fold_to_ascii;

pub const CATEGORY_DOCUMENT_SORTS: [&str; 3] = ["alphanumeric", "updated", "created"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CategoryDocumentSort {
    Alphanumeric,
    Updated,
    Created,
}

impl CategoryDocumentSort {
    pub fn as_str(self) -> &'static str {
        match self {
            CategoryDocumentSort::Alphanumeric => "alphanumeric",
            CategoryDocumentSort::Updated => "updated",
            CategoryDocumentSort::Created => "created",
        }
    }

    pub fn parse(value: &str) -> Option<CategoryDocumentSort> {
        match value {
            "alphanumeric" => Some(CategoryDocumentSort::Alphanumeric),
            "updated" => Some(CategoryDocumentSort::Updated),
            "created" => Some(CategoryDocumentSort::Created),
            _ => None,
        }
    }
}

pub const DEFAULT_CATEGORY_DOCUMENT_SORT: CategoryDocumentSort = CategoryDocumentSort::Alphanumeric;

pub fn is_category_document_sort(value: Option<&str>) -> bool {
    matches!(value, Some(v) if CategoryDocumentSort::parse(v).is_some())
}

pub trait SortableDocument {
    fn created_at(&self) -> i64;
    fn updated_at(&self) -> i64;
}

pub fn collate_numeric(a: &str, b: &str) -> Ordering {
    fn chunks(text: &str) -> Vec<(bool, String)> {
        let folded = fold_to_ascii(text);
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in folded.chars() {
            let digit = c.is_ascii_digit();
            match out.last_mut() {
                Some((is_digit, run)) if *is_digit == digit => run.push(c),
                _ => out.push((digit, c.to_string())),
            }
        }
        out
    }
    let left = chunks(a);
    let right = chunks(b);
    for (l, r) in left.iter().zip(right.iter()) {
        let ordering = match (l.0, r.0) {
            (true, true) => {
                let ln = l.1.trim_start_matches('0');
                let rn = r.1.trim_start_matches('0');
                ln.len().cmp(&rn.len()).then_with(|| ln.cmp(rn))
            }
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => l.1.cmp(&r.1),
        };
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    left.len().cmp(&right.len())
}

pub fn category_document_comparator<'a, T: SortableDocument + 'a>(
    sort: Option<CategoryDocumentSort>,
    title: impl Fn(&T) -> String + 'a,
    _lang: &str,
) -> Box<dyn Fn(&T, &T) -> Ordering + 'a> {
    let by_title = move |left: &T, right: &T| collate_numeric(&title(left), &title(right));
    match sort {
        Some(CategoryDocumentSort::Updated) => Box::new(move |left: &T, right: &T| {
            right.updated_at().cmp(&left.updated_at()).then_with(|| by_title(left, right))
        }),
        Some(CategoryDocumentSort::Created) => Box::new(move |left: &T, right: &T| {
            right.created_at().cmp(&left.created_at()).then_with(|| by_title(left, right))
        }),
        _ => Box::new(by_title),
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CategoryDocumentListing {
    pub document_sort: Option<CategoryDocumentSort>,
    pub document_limit: Option<i64>,
}

pub fn parse_category_document_listing(
    body: &Map<String, Value>,
) -> std::result::Result<CategoryDocumentListing, String> {
    let sort_value = body.get("documentSort").filter(|v| !v.is_null());
    let limit_value = body.get("documentLimit").filter(|v| !v.is_null());

    let mut document_sort = None;
    if let Some(value) = sort_value {
        match value.as_str().and_then(CategoryDocumentSort::parse) {
            Some(sort) => document_sort = Some(sort),
            None => {
                return Err(format!(
                    "documentSort must be one of: {}",
                    CATEGORY_DOCUMENT_SORTS.join(", ")
                ))
            }
        }
    }

    let mut document_limit = None;
    if let Some(value) = limit_value {
        let valid = match value {
            Value::Number(number) => number
                .as_f64()
                .filter(|float| float.fract() == 0.0 && *float >= 1.0)
                .map(|float| float as i64),
            _ => None,
        };
        match valid {
            Some(limit) => document_limit = Some(limit),
            None => return Err("documentLimit must be a positive integer".to_owned()),
        }
    }

    Ok(CategoryDocumentListing { document_sort, document_limit })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Doc {
        title: &'static str,
        created: i64,
        updated: i64,
    }
    impl SortableDocument for Doc {
        fn created_at(&self) -> i64 {
            self.created
        }
        fn updated_at(&self) -> i64 {
            self.updated
        }
    }

    #[test]
    fn numeric_collation() {
        assert_eq!(collate_numeric("item 2", "item 10"), Ordering::Less);
        assert_eq!(collate_numeric("Apple", "apple"), Ordering::Equal);
        assert_eq!(collate_numeric("a", "b"), Ordering::Less);
    }

    #[test]
    fn comparators() {
        let mut docs = vec![
            Doc { title: "b", created: 1, updated: 5 },
            Doc { title: "a", created: 2, updated: 5 },
            Doc { title: "c", created: 3, updated: 9 },
        ];
        let by_updated = category_document_comparator(
            Some(CategoryDocumentSort::Updated),
            |d: &Doc| d.title.to_owned(),
            "en",
        );
        docs.sort_by(|a, b| by_updated(a, b));
        assert_eq!(docs.iter().map(|d| d.title).collect::<Vec<_>>(), vec!["c", "a", "b"]);
        let by_title = category_document_comparator(None, |d: &Doc| d.title.to_owned(), "en");
        docs.sort_by(|a, b| by_title(a, b));
        assert_eq!(docs.iter().map(|d| d.title).collect::<Vec<_>>(), vec!["a", "b", "c"]);
    }

    #[test]
    fn listing_bodies() {
        let ok = json!({"documentSort": "updated", "documentLimit": 5});
        let parsed = parse_category_document_listing(ok.as_object().unwrap()).unwrap();
        assert_eq!(parsed.document_sort, Some(CategoryDocumentSort::Updated));
        assert_eq!(parsed.document_limit, Some(5));
        assert!(parse_category_document_listing(json!({"documentSort": "x"}).as_object().unwrap()).is_err());
        assert!(parse_category_document_listing(json!({"documentLimit": 0}).as_object().unwrap()).is_err());
        assert!(parse_category_document_listing(json!({"documentLimit": null}).as_object().unwrap()).is_ok());
    }
}
