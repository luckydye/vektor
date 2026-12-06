//! Text normalisation shared by indexing and ranking.
//! Port of `server/src/search/text.ts`.


use regex::Regex;

fn tag_re() -> &'static Regex {
    crate::static_regex!(r"<[^>]+>")
}

fn non_word_re() -> &'static Regex {
    crate::static_regex!(r"[^\p{L}\p{N}\s]")
}

fn space_re() -> &'static Regex {
    crate::static_regex!(r"\s+")
}

/// Strip tags and punctuation so only words remain.
pub fn strip_markup(input: &str) -> String {
    let without_tags = tag_re().replace_all(input, " ");
    collapse_whitespace(&non_word_re().replace_all(&without_tags, " "))
}

/// Replace tags with spaces and collapse whitespace; punctuation stays.
pub fn strip_tags(input: &str) -> String {
    collapse_whitespace(&tag_re().replace_all(input, " "))
}

fn collapse_whitespace(input: &str) -> String {
    space_re().replace_all(input, " ").trim().to_owned()
}

/// Lowercase and collapse whitespace, for comparison.
pub fn normalize_text(input: &str) -> String {
    strip_markup(input).to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_tags_and_punctuation() {
        assert_eq!(strip_markup("<p>Hello,   <b>world</b>!</p>"), "Hello world");
        assert_eq!(strip_markup("  a-b_c  "), "a b c");
    }

    #[test]
    fn normalizes_case() {
        assert_eq!(normalize_text("Héllo, WORLD"), "héllo world");
    }
}
