//! Document types, child-type policies and placeholder slugs.
//! Port of `server/src/documents/types.ts` (plus `utils/slug.ts`'s `slugify`,
//! which the crate has no other home for).

use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

/// Hidden, immutable system document created for each workflow execution.
pub const WORKFLOW_RUN_DOCUMENT_TYPE: &str = "workflow-run";

/// A git repository, which is a document so that it lives in the tree.
pub const REPOSITORY_DOCUMENT_TYPE: &str = "repository";

const SERIALIZED_DOCUMENT_TYPES: [&str; 2] = ["canvas", "workflow"];

pub fn is_serialized_document_type(document_type: Option<&str>) -> bool {
    matches!(document_type, Some(t) if SERIALIZED_DOCUMENT_TYPES.contains(&t))
}

/// Whether the document's persisted lock is enabled.
pub fn document_is_readonly(readonly: bool) -> bool {
    readonly
}

/// Optional child-type policies for document types. Types omitted may parent any
/// document type; a present empty list forbids all children.
pub fn allowed_child_document_types(parent_type: &str) -> Option<&'static [&'static str]> {
    match parent_type {
        "workflow" => Some(&[WORKFLOW_RUN_DOCUMENT_TYPE]),
        "database" => Some(&["record"]),
        WORKFLOW_RUN_DOCUMENT_TYPE => Some(&[]),
        // A repository's contents are files in git, not documents in the tree.
        REPOSITORY_DOCUMENT_TYPE => Some(&[]),
        _ => None,
    }
}

pub fn allows_child_document_type(parent_type: Option<&str>, child_type: Option<&str>) -> bool {
    match allowed_child_document_types(parent_type.unwrap_or("document")) {
        None => true,
        Some(allowed) => allowed.contains(&child_type.unwrap_or("document")),
    }
}

/// Document types that support the comments overlay.
pub const COMMENTABLE_DOCUMENT_TYPES: [&str; 1] = ["document"];
pub const DOCUMENT_EDITOR_TYPES: [&str; 3] = ["document", "workflow", "record"];

pub fn supports_comments(document_type: Option<&str>) -> bool {
    COMMENTABLE_DOCUMENT_TYPES.contains(&document_type.unwrap_or("document"))
}

pub fn supports_document_editor(document_type: Option<&str>) -> bool {
    DOCUMENT_EDITOR_TYPES.contains(&document_type.unwrap_or("document"))
}

const PLACEHOLDER_DOCUMENT_TITLES: [(&str, &str); 6] = [
    ("document", "Untitled Document"),
    ("canvas", "Untitled Canvas"),
    ("database", "Untitled Database"),
    ("workflow", "Untitled Workflow"),
    ("repository", "Untitled Repository"),
    ("record", "Untitled Record"),
];

/// What a document is called when it is created before the user has named it.
pub fn placeholder_document_title(document_type: Option<&str>) -> &'static str {
    let wanted = document_type.unwrap_or("document");
    PLACEHOLDER_DOCUMENT_TITLES
        .iter()
        .find(|(kind, _)| *kind == wanted)
        .map(|(_, title)| *title)
        .unwrap_or("Untitled")
}

fn placeholder_slugs() -> Vec<String> {
    let mut slugs: Vec<String> =
        PLACEHOLDER_DOCUMENT_TITLES.iter().map(|(_, title)| slugify(title)).collect();
    slugs.push(slugify("Untitled"));
    slugs
}

/// The slug a title the URL cannot carry falls back to.
pub fn fallback_document_slug(unique_part: &str) -> String {
    let chars: Vec<char> = unique_part.chars().collect();
    let start = chars.len().saturating_sub(8);
    format!("document-{}", chars[start..].iter().collect::<String>())
}

/// `^document-[0-9a-f]{8}$`
fn is_fallback_slug(slug: &str) -> bool {
    match slug.strip_prefix("document-") {
        Some(rest) => {
            rest.len() == 8 && rest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }
        None => false,
    }
}

/// `slug.replace(/-\d+$/, "")`
fn strip_numeric_suffix(slug: &str) -> &str {
    let trimmed = slug.trim_end_matches(|c: char| c.is_ascii_digit());
    if trimmed.len() < slug.len() && trimmed.ends_with('-') {
        &trimmed[..trimmed.len() - 1]
    } else {
        slug
    }
}

/// Whether a slug still comes from a placeholder title rather than one somebody
/// chose. The uniquifier the generator appends ("-2") stays replaceable too.
pub fn is_placeholder_document_slug(slug: &str) -> bool {
    // Before stripping the uniquifier too: a fallback slug can end in digits.
    if is_fallback_slug(slug) {
        return true;
    }
    let base = strip_numeric_suffix(slug);
    placeholder_slugs().iter().any(|placeholder| placeholder == base) || is_fallback_slug(base)
}

fn latin_letter_expansion(letter: char) -> Option<&'static str> {
    Some(match letter {
        'æ' => "ae",
        'œ' => "oe",
        'ø' => "o",
        'ß' => "ss",
        'þ' => "th",
        'ð' => "d",
        'đ' => "d",
        'ħ' => "h",
        'ı' => "i",
        'ł' => "l",
        'ŋ' => "n",
        'ŧ' => "t",
        _ => return None,
    })
}

/// Plain ASCII rather than a per-language transliteration (`Über` -> `uber`).
pub fn fold_to_ascii(text: &str) -> String {
    let decomposed: String = text.nfkd().filter(|c| !is_combining_mark(*c)).collect();
    let mut out = String::with_capacity(decomposed.len());
    for letter in decomposed.to_lowercase().chars() {
        match latin_letter_expansion(letter) {
            Some(expansion) => out.push_str(expansion),
            None => out.push(letter),
        }
    }
    out
}

/// URL-safe slug for a piece of text; `""` for scripts with no ASCII fold.
pub fn slugify(text: &str) -> String {
    let folded = fold_to_ascii(text);
    let mut out = String::with_capacity(folded.len());
    let mut pending_dash = false;
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if pending_dash && !out.is_empty() {
                out.push('-');
            }
            pending_dash = false;
            out.push(c);
        } else {
            pending_dash = true;
        }
    }
    out
}

/// Document slugs the app owns; suffixed silently rather than rejected.
pub const RESERVED_DOCUMENT_SLUGS: [&str; 1] = ["new"];

pub fn is_reserved_document_slug(slug: &str) -> bool {
    RESERVED_DOCUMENT_SLUGS.contains(&slug)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_policies() {
        assert!(allows_child_document_type(None, Some("document")));
        assert!(allows_child_document_type(Some("database"), Some("record")));
        assert!(!allows_child_document_type(Some("database"), None));
        assert!(!allows_child_document_type(Some("repository"), Some("document")));
        assert!(allows_child_document_type(Some("workflow"), Some("workflow-run")));
        assert!(!allows_child_document_type(Some("workflow"), None));
        assert!(!allows_child_document_type(Some("workflow-run"), Some("workflow-run")));
    }

    #[test]
    fn placeholder_slugs_are_recognized() {
        assert!(is_placeholder_document_slug("untitled-document"));
        assert!(is_placeholder_document_slug("untitled-document-1234567"));
        assert!(is_placeholder_document_slug("untitled"));
        assert!(is_placeholder_document_slug("document-1a2b3c4d"));
        assert!(is_placeholder_document_slug("document-1a2b3c4d-5"));
        assert!(!is_placeholder_document_slug("my-notes"));
        assert!(!is_placeholder_document_slug("document-xyz"));
    }

    #[test]
    fn slugs() {
        assert_eq!(slugify("Über Straße!"), "uber-strasse");
        assert_eq!(slugify("  --Hello,   World--  "), "hello-world");
        assert_eq!(slugify("日本語"), "");
        assert_eq!(fallback_document_slug("doc_12345678-aaaa-bbbb"), "document-aaa-bbbb");
    }
}
