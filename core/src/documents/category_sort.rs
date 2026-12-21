use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

use super::types::fold_to_ascii;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_collation() {
        assert_eq!(collate_numeric("item 2", "item 10"), Ordering::Less);
        assert_eq!(collate_numeric("Apple", "apple"), Ordering::Equal);
        assert_eq!(collate_numeric("a", "b"), Ordering::Less);
    }
}
