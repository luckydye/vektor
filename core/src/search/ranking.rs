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

pub const MIN_SEMANTIC_SIMILARITY: f64 = 0.6;
const MIN_SEMANTIC_MARGIN: f64 = 0.1;
const SEMANTIC_RANKING_WEIGHT: f64 = 0.4;
const STRICT_SEMANTIC_MARGIN: f64 = 0.2;
const STRICT_MIN_KEYWORD_SCORE: f64 = 1.0;

#[derive(Debug, Clone, Copy, Default)]
pub struct RankingOptions {
    pub strict: bool,
}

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

pub fn default_semantic_margin() -> f64 {
    MIN_SEMANTIC_MARGIN
}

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

/// The searchable text of one candidate. Only borrowed while the candidate is scored, so the
/// embedding and the scoring text are never held for the whole corpus at once.
pub struct CandidateText<'a> {
    pub title: &'a str,
    pub scoring_text: &'a str,
    pub embedding: Option<&'a str>,
    pub embedding_model: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct RankedCandidate<T> {
    pub candidate: T,
    pub rank: f64,
}

/// The text a candidate is keyword-scored on, and the text its snippet is cut from.
pub fn candidate_scoring_text(title: &str, scoring_text: &str) -> String {
    [title, scoring_text].into_iter().filter(|part| !part.is_empty()).collect::<Vec<&str>>().join("\n\n")
}

struct ScoredCandidate<T> {
    candidate: T,
    keyword_score: f64,
    similarity: Option<f64>,
}

/// Ranks candidates one at a time as they stream in. Keeps every similarity (for the corpus
/// baseline) but no text: snippets are only built for the page that is returned.
pub struct SearchRanker<'a, T> {
    embedding_model: &'a str,
    query: &'a str,
    query_embedding: Option<&'a [f64]>,
    options: RankingOptions,
    similarities: Vec<f64>,
    scored: Vec<ScoredCandidate<T>>,
}

impl<'a, T> SearchRanker<'a, T> {
    pub fn new(
        embedding_model: &'a str,
        query: &'a str,
        query_embedding: Option<&'a [f64]>,
        options: RankingOptions,
    ) -> Self {
        Self { embedding_model, query, query_embedding, options, similarities: Vec::new(), scored: Vec::new() }
    }

    fn min_keyword_score(&self) -> f64 {
        if self.options.strict { STRICT_MIN_KEYWORD_SCORE } else { 0.0 }
    }

    pub fn push(&mut self, candidate: T, text: CandidateText<'_>) {
        let similarity = match self.query_embedding {
            Some(query_vector) if text.embedding_model == Some(self.embedding_model) => {
                parse_embedding(text.embedding).map(|vector| cosine_similarity(query_vector, &vector))
            }
            _ => None,
        };
        if let Some(similarity) = similarity {
            self.similarities.push(similarity);
        }

        let scoring_text = candidate_scoring_text(text.title, text.scoring_text);
        let keyword_score = score_keyword_overlap(self.query, &scoring_text);
        let has_keyword_match = keyword_score > 0.0 && keyword_score >= self.min_keyword_score();
        // The semantic threshold never drops below MIN_SEMANTIC_SIMILARITY, so a candidate at or
        // under it can only ever match by keyword.
        let may_match_semantically = similarity.is_some_and(|value| value > MIN_SEMANTIC_SIMILARITY);
        if !has_keyword_match && !may_match_semantically {
            return;
        }

        self.scored.push(ScoredCandidate { candidate, keyword_score, similarity });
    }

    pub fn finish(self) -> Vec<RankedCandidate<T>> {
        let threshold = semantic_match_threshold(
            &self.similarities,
            if self.options.strict { STRICT_SEMANTIC_MARGIN } else { MIN_SEMANTIC_MARGIN },
        );
        let min_keyword_score = self.min_keyword_score();

        let mut ranked: Vec<RankedCandidate<T>> = Vec::new();
        for item in self.scored {
            let semantic_boost = semantic_relevance(item.similarity, threshold);
            let has_keyword_match = item.keyword_score > 0.0 && item.keyword_score >= min_keyword_score;
            if !has_keyword_match && semantic_boost == 0.0 {
                continue;
            }

            ranked.push(RankedCandidate {
                rank: score_to_rank(item.keyword_score + semantic_boost * SEMANTIC_RANKING_WEIGHT),
                candidate: item.candidate,
            });
        }

        ranked.sort_by(|left, right| {
            left.rank.partial_cmp(&right.rank).unwrap_or(std::cmp::Ordering::Equal)
        });
        ranked
    }
}

#[derive(Debug, Clone)]
pub struct KeywordMatch {
    pub rank: f64,
    pub snippet: String,
}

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

    #[derive(Clone)]
    struct Doc {
        title: String,
        text: String,
        embedding: Option<String>,
        model: Option<String>,
    }

    fn doc(title: &str, text: &str, embedding: Option<&str>) -> Doc {
        Doc {
            title: title.into(),
            text: text.into(),
            embedding: embedding.map(|e| e.to_string()),
            model: embedding.map(|_| "m".to_string()),
        }
    }

    fn rank_search_candidates(
        embedding_model: &str,
        query: &str,
        query_embedding: Option<&[f64]>,
        docs: Vec<Doc>,
        options: &RankingOptions,
    ) -> Vec<RankedCandidate<Doc>> {
        let mut ranker = SearchRanker::new(embedding_model, query, query_embedding, *options);
        for doc in docs {
            let text = CandidateText {
                title: &doc.title,
                scoring_text: &doc.text,
                embedding: doc.embedding.as_deref(),
                embedding_model: doc.model.as_deref(),
            };
            ranker.push(doc.clone(), text);
        }
        ranker.finish()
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
        assert!(rank_keyword_match("hello zzz", "hello there", &RankingOptions { strict: true }).is_some());
        assert!(rank_keyword_match("hello zzz yyy", "hello there", &RankingOptions { strict: true }).is_none());
        assert!(rank_keyword_match("hello zzz", "hello there", &RankingOptions::default()).is_some());
    }
}
