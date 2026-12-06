//! Scoring and presenting search hits: keyword overlap, semantic similarity,
//! and the snippet shown under each result. Pure functions over text and stored
//! embeddings the caller has already read. Port of `server/src/search/ranking.ts`.
//!
//! String offsets that the TS compares or slices (`indexOf`, `slice`) are UTF-16
//! code unit offsets; they are reproduced here so scores and snippets agree.

use std::collections::HashSet;

use regex::Regex;

use crate::documents::schema::element::escape_html;
use crate::search::embedding::parse_embedding;
use crate::search::text::{normalize_text, strip_markup};
use crate::wire;

fn quote_re() -> &'static Regex {
    crate::static_regex!(r#""([^"]+)""#)
}

fn query_word_re() -> &'static Regex {
    crate::static_regex!(r"[a-z0-9*]+")
}

fn plain_word_re() -> &'static Regex {
    crate::static_regex!(r"[a-z0-9]+")
}

/// Dot product of two vectors of equal, non-zero length (embeddings are
/// normalised, so this is the cosine); 0 otherwise.
pub fn cosine_similarity(left: &[f64], right: &[f64]) -> f64 {
    if left.is_empty() || right.is_empty() || left.len() != right.len() {
        return 0.0;
    }
    let mut total = 0.0;
    for index in 0..left.len() {
        total += left[index] * right[index];
    }
    total
}

pub fn extract_query_terms(query: &str) -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();
    for captures in quote_re().captures_iter(query) {
        candidates.push(normalize_text(&captures[1]).trim().to_string());
    }
    let unquoted = quote_re().replace_all(query, " ");
    let normalized = normalize_text(&unquoted);
    for found in query_word_re().find_iter(&normalized) {
        candidates.push(found.as_str().trim_end_matches('*').to_string());
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut terms: Vec<String> = Vec::new();
    for term in candidates {
        if term.is_empty() {
            continue;
        }
        if seen.insert(term.clone()) {
            terms.push(term);
        }
    }
    terms
}

pub fn score_keyword_overlap(query: &str, text: &str) -> f64 {
    let haystack = normalize_text(text);
    let terms = extract_query_terms(query);
    if terms.is_empty() {
        return 0.0;
    }

    let mut score = 0.0;
    for term in &terms {
        if let Some(byte_index) = haystack.find(term.as_str()) {
            let exact_index = wire::utf16_offset(&haystack, byte_index);
            score += if term.contains(' ') { 1.5 } else { 1.0 };
            if exact_index < 80 {
                score += 0.5;
            }
            if exact_index == 0 {
                score += 0.5;
            }
            continue;
        }

        if !term.contains(' ') {
            let prefix_index = plain_word_re()
                .find_iter(&haystack)
                .position(|word| word.as_str().starts_with(term.as_str()));
            if let Some(index) = prefix_index {
                score += 0.8;
                if index < 8 {
                    score += 0.3;
                }
            }
        }
    }

    score / terms.len() as f64
}

/// Below this cosine similarity a semantic match is treated as noise.
pub const MIN_SEMANTIC_SIMILARITY: f64 = 0.6;
/// How far a similarity must sit above the corpus baseline to count as a match.
const MIN_SEMANTIC_MARGIN: f64 = 0.1;
const SEMANTIC_RANKING_WEIGHT: f64 = 0.4;
/// The same margin under [`RankingOptions::strict`].
const STRICT_SEMANTIC_MARGIN: f64 = 0.2;
/// The keyword score [`RankingOptions::strict`] demands.
const STRICT_MIN_KEYWORD_SCORE: f64 = 1.0;

#[derive(Debug, Clone, Copy, Default)]
pub struct RankingOptions {
    /// Rank as a space the searcher is not in: a hit has to earn its place there.
    pub strict: bool,
}

/// The similarity a document must reach before similarity alone makes it a
/// result: the median of the corpus plus `margin`, floored at
/// [`MIN_SEMANTIC_SIMILARITY`]. Pass [`default_semantic_margin`] for the usual margin.
pub fn semantic_match_threshold(similarities: &[f64], margin: f64) -> f64 {
    if similarities.is_empty() {
        return MIN_SEMANTIC_SIMILARITY;
    }

    let mut sorted: Vec<f64> = similarities.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let middle = sorted.len() / 2;
    let median = if sorted.len() % 2 == 1 {
        sorted[middle]
    } else {
        (sorted[middle - 1] + sorted[middle]) / 2.0
    };

    f64::max(MIN_SEMANTIC_SIMILARITY, median + margin)
}

/// The margin `semanticMatchThreshold` uses when none is given.
pub fn default_semantic_margin() -> f64 {
    MIN_SEMANTIC_MARGIN
}

/// The part of a similarity above the baseline. Zero means "no semantic match".
pub fn semantic_relevance(similarity: Option<f64>, threshold: f64) -> f64 {
    match similarity {
        None => 0.0,
        Some(value) => f64::max(0.0, value - threshold),
    }
}

pub fn score_to_rank(score: f64) -> f64 {
    1.0 / (1.0 + f64::max(0.0, score))
}

pub fn build_search_snippet(query: &str, text: &str) -> String {
    let normalized_text = strip_markup(text);
    if normalized_text.is_empty() {
        return String::new();
    }

    let terms = extract_query_terms(query);
    let lower_text = normalized_text.to_lowercase();
    let mut start_index: usize = 0;

    for term in &terms {
        if let Some(byte_index) = lower_text.find(term.to_lowercase().as_str()) {
            start_index = wire::utf16_offset(&lower_text, byte_index).saturating_sub(60);
            break;
        }
    }

    let units: Vec<u16> = normalized_text.encode_utf16().collect();
    let begin = start_index.min(units.len());
    let end = (start_index + 220).min(units.len());
    let excerpt = String::from_utf16_lossy(&units[begin..end]).trim().to_string();
    let mut highlighted = escape_html(&excerpt);

    let mut by_length: Vec<&String> = terms.iter().collect();
    by_length.sort_by(|left, right| wire::utf16_len(right).cmp(&wire::utf16_len(left)));
    for term in by_length {
        if term.is_empty() {
            continue;
        }
        let pattern = format!("(?i){}", regex::escape(term));
        if let Ok(re) = Regex::new(&pattern) {
            highlighted = re
                .replace_all(&highlighted, |caps: &regex::Captures| {
                    format!("<mark>{}</mark>", &caps[0])
                })
                .into_owned();
        }
    }

    highlighted
}

/// What ranking needs of a candidate row.
pub trait SearchCandidate {
    /// Title text, already decoded from its stored property value.
    fn title(&self) -> &str;
    /// The indexed text, or the body where the index is missing, capped by the caller.
    fn scoring_text(&self) -> &str;
    fn search_embedding(&self) -> Option<&str>;
    fn search_embedding_model(&self) -> Option<&str>;
}

#[derive(Debug, Clone)]
pub struct RankedCandidate<T> {
    pub candidate: T,
    pub rank: f64,
    pub snippet: String,
}

/// The title is scored separately: the indexed text lags a title edit.
fn text_for_scoring<T: SearchCandidate>(candidate: &T) -> String {
    let parts: Vec<&str> = vec![candidate.title(), candidate.scoring_text()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect();
    parts.join("\n\n")
}

/// The candidates a query matches, best first: a lexical match, or a
/// similarity above the corpus baseline. `query_embedding` is `None` when the
/// embedding runtime is unavailable, leaving keyword matching on its own.
/// `embedding_model` is the current embedder's model: stored vectors of another
/// model are ignored.
pub fn rank_search_candidates<T: SearchCandidate>(
    embedding_model: &str,
    query: &str,
    query_embedding: Option<&[f64]>,
    candidates: Vec<T>,
    options: &RankingOptions,
) -> Vec<RankedCandidate<T>> {
    struct Scored<T> {
        candidate: T,
        text: String,
        keyword_score: f64,
        similarity: Option<f64>,
    }

    let mut scored: Vec<Scored<T>> = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let mut similarity: Option<f64> = None;
        if let Some(query_vector) = query_embedding {
            if candidate.search_embedding_model() == Some(embedding_model) {
                if let Some(document_vector) = parse_embedding(candidate.search_embedding()) {
                    similarity = Some(cosine_similarity(query_vector, &document_vector));
                }
            }
        }

        let text = text_for_scoring(&candidate);
        let keyword_score = score_keyword_overlap(query, &text);
        scored.push(Scored { candidate, text, keyword_score, similarity });
    }

    // A property of the corpus, so it needs every candidate scored first.
    let similarities: Vec<f64> = scored.iter().filter_map(|item| item.similarity).collect();
    let threshold = semantic_match_threshold(
        &similarities,
        if options.strict { STRICT_SEMANTIC_MARGIN } else { MIN_SEMANTIC_MARGIN },
    );
    let min_keyword_score = if options.strict { STRICT_MIN_KEYWORD_SCORE } else { 0.0 };

    let mut ranked: Vec<RankedCandidate<T>> = Vec::new();
    for item in scored {
        let semantic_boost = semantic_relevance(item.similarity, threshold);
        let has_keyword_match = item.keyword_score > 0.0 && item.keyword_score >= min_keyword_score;
        if !has_keyword_match && semantic_boost == 0.0 {
            continue;
        }

        // Reciprocal rank keeps exact and prefix matches ahead of broad similarity
        // without collapsing strong lexical matches into rank-zero ties.
        ranked.push(RankedCandidate {
            rank: score_to_rank(item.keyword_score + semantic_boost * SEMANTIC_RANKING_WEIGHT),
            snippet: build_search_snippet(query, &item.text),
            candidate: item.candidate,
        });
    }

    ranked.sort_by(|left, right| {
        left.rank.partial_cmp(&right.rank).unwrap_or(std::cmp::Ordering::Equal)
    });
    ranked
}

#[derive(Debug, Clone)]
pub struct KeywordMatch {
    pub rank: f64,
    pub snippet: String,
}

/// Rank for text with no embedding (files). `None` when the query does not match.
pub fn rank_keyword_match(query: &str, text: &str, options: &RankingOptions) -> Option<KeywordMatch> {
    let keyword_score = score_keyword_overlap(query, text);
    if keyword_score == 0.0 || (options.strict && keyword_score < STRICT_MIN_KEYWORD_SCORE) {
        return None;
    }

    Some(KeywordMatch {
        rank: score_to_rank(keyword_score),
        snippet: build_search_snippet(query, text),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-12
    }

    struct Doc {
        title: String,
        text: String,
        embedding: Option<String>,
        model: Option<String>,
    }

    impl SearchCandidate for Doc {
        fn title(&self) -> &str {
            &self.title
        }
        fn scoring_text(&self) -> &str {
            &self.text
        }
        fn search_embedding(&self) -> Option<&str> {
            self.embedding.as_deref()
        }
        fn search_embedding_model(&self) -> Option<&str> {
            self.model.as_deref()
        }
    }

    fn doc(title: &str, text: &str, embedding: Option<&str>) -> Doc {
        Doc {
            title: title.into(),
            text: text.into(),
            embedding: embedding.map(|e| e.to_string()),
            model: embedding.map(|_| "m".to_string()),
        }
    }

    #[test]
    fn cosine_is_a_dot_product_with_length_guard() {
        assert!(close(cosine_similarity(&[1.0, 2.0], &[3.0, 4.0]), 11.0));
        assert_eq!(cosine_similarity(&[], &[]), 0.0);
        assert_eq!(cosine_similarity(&[1.0], &[1.0, 2.0]), 0.0);
    }

    #[test]
    fn threshold_uses_median_plus_margin() {
        assert!(close(semantic_match_threshold(&[], 0.1), 0.6));
        assert!(close(semantic_match_threshold(&[0.5, 0.9, 0.7], 0.1), 0.8));
        assert!(close(semantic_match_threshold(&[0.7, 0.9], 0.1), 0.9));
        assert!(close(semantic_match_threshold(&[0.1, 0.2, 0.3], 0.1), 0.6));
        assert!(close(semantic_match_threshold(&[0.7], 0.2), 0.9));
    }

    #[test]
    fn relevance_is_the_part_above_the_baseline() {
        assert_eq!(semantic_relevance(None, 0.6), 0.0);
        assert_eq!(semantic_relevance(Some(0.5), 0.6), 0.0);
        assert!(close(semantic_relevance(Some(0.9), 0.6), 0.3));
    }

    #[test]
    fn rank_is_reciprocal() {
        assert_eq!(score_to_rank(0.0), 1.0);
        assert_eq!(score_to_rank(-3.0), 1.0);
        assert_eq!(score_to_rank(1.0), 0.5);
        assert!(close(score_to_rank(3.0), 0.25));
    }

    #[test]
    fn extracts_terms() {
        assert_eq!(
            extract_query_terms(r#"Hello "Big World" hello foo*"#),
            vec!["big world".to_string(), "hello".to_string(), "foo".to_string()]
        );
        assert!(extract_query_terms("   ").is_empty());
    }

    #[test]
    fn keyword_overlap_scores() {
        assert!(close(score_keyword_overlap("hello world", "Hello World foo"), 1.75));
        assert_eq!(score_keyword_overlap("zzz", "hello world"), 0.0);
        assert_eq!(score_keyword_overlap("", "hello"), 0.0);
        // Not at the start, but within the first 80 characters.
        assert!(close(score_keyword_overlap("world", "hello world"), 1.5));
    }

    #[test]
    fn snippet_highlights_terms() {
        let snippet = build_search_snippet("world", "<p>Hello World</p>");
        assert_eq!(snippet, "Hello <mark>World</mark>");
        assert_eq!(build_search_snippet("x", "   "), "");
    }

    #[test]
    fn ranks_keyword_matches_and_drops_misses() {
        let docs = vec![
            doc("", "nothing relevant", None),
            doc("", "a hello world story", None),
            doc("Hello", "hello again", None),
        ];
        let ranked = rank_search_candidates("m", "hello", None, docs, &RankingOptions::default());
        assert_eq!(ranked.len(), 2);
        assert!(ranked[0].rank <= ranked[1].rank);
        assert_eq!(ranked[0].candidate.title, "Hello");
    }

    #[test]
    fn semantic_match_needs_to_clear_the_corpus_baseline() {
        let docs = vec![
            doc("", "alpha", Some("[1,0]")),
            doc("", "beta", Some("[0.7,0]")),
            doc("", "gamma", Some("[0.7,0]")),
        ];
        let query = [1.0, 0.0];
        let ranked =
            rank_search_candidates("m", "unrelated", Some(&query), docs, &RankingOptions::default());
        // median 0.7 -> threshold 0.8; only the first clears it: boost 0.2.
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].candidate.text, "alpha");
        assert!(close(ranked[0].rank, 1.0 / (1.0 + 0.2 * 0.4)));
    }

    #[test]
    fn other_models_are_ignored_and_strict_demands_exact_terms() {
        let mut other = doc("", "hello", Some("[1,0]"));
        other.model = Some("old".into());
        let query = [1.0, 0.0];
        let ranked = rank_search_candidates(
            "m",
            "zzz",
            Some(&query),
            vec![other],
            &RankingOptions::default(),
        );
        assert!(ranked.is_empty());

        assert!(rank_keyword_match("hello", "hello there", &RankingOptions { strict: true }).is_some());
        // "hello" scores 2 (exact, at 0) and averages to exactly 1 with one miss,
        // which strict accepts as in TS; two misses average below it.
        assert!(rank_keyword_match("hello zzz", "hello there", &RankingOptions { strict: true }).is_some());
        assert!(rank_keyword_match("hello zzz yyy", "hello there", &RankingOptions { strict: true }).is_none());
        assert!(rank_keyword_match("hello zzz", "hello there", &RankingOptions::default()).is_some());
    }
}
