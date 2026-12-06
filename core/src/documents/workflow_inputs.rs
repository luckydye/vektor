//! Which inputs a workflow script expects. Port of
//! `server/src/documents/workflowInputs.ts`.
//!
//! A workflow script has no manifest: it reads whatever it wants off the `input`
//! global, so the fields are recovered from the source. The scan is deliberately
//! syntactic and forgiving. Offsets used for ordering are byte offsets, which
//! order the same as the TS's UTF-16 offsets.

use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;

/// What the prompt should show for a field; the name is the convention.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkflowInputKind {
    Text,
    File,
    Document,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkflowInputField {
    pub name: String,
    /// The script reads it with no fallback, so a run without it cannot work.
    pub required: bool,
    pub kind: WorkflowInputKind,
}

/// `docId`, `documentId`, `targetDocumentId` but not `docIdList`.
fn document_input() -> &'static Regex {
    crate::static_regex!(r"(?i)doc(ument)?id$")
}

/// `file`, `csvFile`, `source_file`; the camel/snake boundary keeps `profile` out.
fn file_input() -> &'static Regex {
    crate::static_regex!(r"^file$|[_-]file$|[a-z0-9]File$")
}

pub fn workflow_input_kind(name: &str) -> WorkflowInputKind {
    if document_input().is_match(name) {
        WorkflowInputKind::Document
    } else if file_input().is_match(name) {
        WorkflowInputKind::File
    } else {
        WorkflowInputKind::Text
    }
}

/// Drop comments while leaving string and template literals intact.
fn strip_comments(code: &str) -> String {
    let chars: Vec<char> = code.chars().collect();
    let mut out = String::with_capacity(code.len());
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if c == '"' || c == '\'' || c == '`' {
            out.push(c);
            index += 1;
            while index < chars.len() {
                if chars[index] == '\\' {
                    for escaped in chars.iter().skip(index).take(2) {
                        out.push(*escaped);
                    }
                    index += 2;
                    continue;
                }
                out.push(chars[index]);
                index += 1;
                if chars[index - 1] == c {
                    break;
                }
            }
            continue;
        }
        if c == '/' && chars.get(index + 1) == Some(&'/') {
            while index < chars.len() && chars[index] != '\n' {
                index += 1;
            }
            continue;
        }
        if c == '/' && chars.get(index + 1) == Some(&'*') {
            index += 2;
            while index < chars.len() && !(chars[index] == '*' && chars.get(index + 1) == Some(&'/')) {
                index += 1;
            }
            index += 2;
            continue;
        }
        out.push(c);
        index += 1;
    }
    out
}

/// `input.name` / `input?.name`
fn dot_access() -> &'static Regex {
    crate::static_regex!(r"(?-u:\b)input\s*(?:\?\.|\.)\s*([A-Za-z_$][A-Za-z0-9_$]*)")
}

/// `input["name"]` / `input?.["name"]`, once per quote character (no backreferences).
fn bracket_access() -> &'static [Regex; 3] {
    static CELL: OnceLock<[Regex; 3]> = OnceLock::new();
    CELL.get_or_init(|| {
        [
            Regex::new(r#"(?-u:\b)input\s*(?:\?\.)?\[\s*"([^"'`]+)"\s*\]"#).expect("valid"),
            Regex::new(r#"(?-u:\b)input\s*(?:\?\.)?\[\s*'([^"'`]+)'\s*\]"#).expect("valid"),
            Regex::new(r#"(?-u:\b)input\s*(?:\?\.)?\[\s*`([^"'`]+)`\s*\]"#).expect("valid"),
        ]
    })
}

/// `const { a, b } = input`
fn destructuring() -> &'static Regex {
    crate::static_regex!(r"(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*input(?-u:\b)")
}

/// A `??` or `||` right after the read: the script has its own fallback.
fn has_fallback_after(rest: &str) -> bool {
    let rest = rest.trim_start();
    rest.starts_with("??") || rest.starts_with("||")
}

/// Split a destructuring pattern on its top-level commas. A default value is
/// often a comma-separated list in a string; splitting inside it would offer
/// each list item as a field of its own.
fn split_pattern_entries(pattern: &str) -> Vec<String> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut entries: Vec<String> = Vec::new();
    let mut depth: i32 = 0;
    let mut start = 0;
    let mut quote: Option<char> = None;
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if let Some(open) = quote {
            if c == '\\' {
                index += 1;
            } else if c == open {
                quote = None;
            }
            index += 1;
            continue;
        }
        if c == '"' || c == '\'' || c == '`' {
            quote = Some(c);
        } else if c == '(' || c == '[' || c == '{' {
            depth += 1;
        } else if c == ')' || c == ']' || c == '}' {
            depth -= 1;
        } else if c == ',' && depth == 0 {
            entries.push(chars[start..index].iter().collect());
            start = index + 1;
        }
        index += 1;
    }
    entries.push(chars[start.min(chars.len())..].iter().collect());
    entries
}

fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' || first == '$' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

struct Found {
    name: String,
    required: bool,
    at: usize,
}

pub fn parse_workflow_input_fields(code: &str) -> Vec<WorkflowInputField> {
    let source = strip_comments(code);
    // A fallback anywhere makes the field optional. The prompt is ordered by
    // where the script first reads each name.
    let mut fields: Vec<Found> = Vec::new();

    let mut record = |name: &str, required: bool, at: usize| {
        match fields.iter_mut().find(|field| field.name == name) {
            Some(existing) => {
                existing.required = existing.required && required;
                existing.at = existing.at.min(at);
            }
            None => fields.push(Found { name: name.to_owned(), required, at }),
        }
    };

    for captures in dot_access().captures_iter(&source) {
        let whole = captures.get(0).expect("whole match");
        let name = &captures[1];
        record(name, !has_fallback_after(&source[whole.end()..]), whole.start());
    }

    for pattern in bracket_access().iter() {
        for captures in pattern.captures_iter(&source) {
            let whole = captures.get(0).expect("whole match");
            let name = &captures[1];
            record(name, !has_fallback_after(&source[whole.end()..]), whole.start());
        }
    }

    for captures in destructuring().captures_iter(&source) {
        let whole = captures.get(0).expect("whole match");
        for entry in split_pattern_entries(&captures[1]) {
            let trimmed = entry.trim();
            if trimmed.is_empty() || trimmed.starts_with("...") {
                continue;
            }
            let name = trimmed.split(|c| c == ':' || c == '=').next().unwrap_or("").trim();
            if !is_identifier(name) {
                continue;
            }
            record(name, !trimmed.contains('='), whole.start());
        }
    }

    fields.sort_by_key(|field| field.at);
    fields
        .into_iter()
        .map(|field| WorkflowInputField {
            kind: workflow_input_kind(&field.name),
            name: field.name,
            required: field.required,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(code: &str) -> Vec<(String, bool)> {
        parse_workflow_input_fields(code).into_iter().map(|f| (f.name, f.required)).collect()
    }

    #[test]
    fn kinds() {
        assert_eq!(workflow_input_kind("docId"), WorkflowInputKind::Document);
        assert_eq!(workflow_input_kind("targetDocumentId"), WorkflowInputKind::Document);
        assert_eq!(workflow_input_kind("docIdList"), WorkflowInputKind::Text);
        assert_eq!(workflow_input_kind("csvFile"), WorkflowInputKind::File);
        assert_eq!(workflow_input_kind("source_file"), WorkflowInputKind::File);
        assert_eq!(workflow_input_kind("profile"), WorkflowInputKind::Text);
    }

    #[test]
    fn dot_and_fallback() {
        let found = names("const a = input.name; const b = input.age ?? 3; input.name");
        assert_eq!(found, vec![("name".to_owned(), true), ("age".to_owned(), false)]);
    }

    #[test]
    fn bracket_and_destructuring() {
        let found = names("const { a, b = 'x,y', ...rest } = input; input[\"c\"]; input?.['d'] || 1");
        assert_eq!(
            found,
            vec![
                ("a".to_owned(), true),
                ("b".to_owned(), false),
                ("c".to_owned(), true),
                ("d".to_owned(), false),
            ]
        );
    }

    #[test]
    fn comments_are_ignored() {
        assert!(names("// input.hidden\n/* input.other */ const url = \"https://x\";").is_empty());
    }
}
