import type { Platform } from "#platform/platform.ts";
import { parseEmbedding } from "#search/embedding.ts";
import { normalizeText, stripMarkup } from "#search/text.ts";
import { escapeHtml } from "#utils/html.ts";

function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || right.length === 0 || left.length !== right.length) {
    return 0;
  }

  let total = 0;
  for (let index = 0; index < left.length; index++) {
    total += left[index] * right[index];
  }
  return total;
}

function extractQueryTerms(query: string): string[] {
  const phrases = [...query.matchAll(/"([^"]+)"/g)].map((match) =>
    normalizeText(match[1]).trim(),
  );
  const unquoted = query.replace(/"[^"]+"/g, " ");
  const words = (normalizeText(unquoted).match(/[a-z0-9*]+/g) ?? []).map((term) =>
    term.replace(/\*+$/g, ""),
  );

  return [...new Set([...phrases, ...words].filter((term) => term.length > 0))];
}

export function scoreKeywordOverlap(query: string, text: string): number {
  const haystack = normalizeText(text);
  const terms = extractQueryTerms(query);
  if (terms.length === 0) {
    return 0;
  }

  let score = 0;
  for (const term of terms) {
    const exactIndex = haystack.indexOf(term);
    if (exactIndex >= 0) {
      score += term.includes(" ") ? 1.5 : 1;
      if (exactIndex < 80) {
        score += 0.5;
      }
      if (exactIndex === 0) {
        score += 0.5;
      }
      continue;
    }

    if (!term.includes(" ")) {
      const words = haystack.match(/[a-z0-9]+/g) ?? [];
      const prefixIndex = words.findIndex((word) => word.startsWith(term));
      if (prefixIndex >= 0) {
        score += 0.8;
        if (prefixIndex < 8) {
          score += 0.3;
        }
      }
    }
  }

  return score / terms.length;
}

export const MIN_SEMANTIC_SIMILARITY = 0.6;
const MIN_SEMANTIC_MARGIN = 0.1;
const SEMANTIC_RANKING_WEIGHT = 0.4;

const STRICT_SEMANTIC_MARGIN = 0.2;
const STRICT_MIN_KEYWORD_SCORE = 1;

export interface RankingOptions {
  strict?: boolean;
}

export function semanticMatchThreshold(
  similarities: number[],
  margin = MIN_SEMANTIC_MARGIN,
): number {
  if (similarities.length === 0) {
    return MIN_SEMANTIC_SIMILARITY;
  }

  const sorted = [...similarities].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;

  return Math.max(MIN_SEMANTIC_SIMILARITY, median + margin);
}

export function semanticRelevance(similarity: number | null, threshold: number): number {
  return similarity === null ? 0 : Math.max(0, similarity - threshold);
}

function scoreToRank(score: number): number {
  return 1 / (1 + Math.max(0, score));
}

function buildSearchSnippet(query: string, text: string): string {
  const normalizedText = stripMarkup(text);
  if (!normalizedText) {
    return "";
  }

  const terms = extractQueryTerms(query);
  const lowerText = normalizedText.toLowerCase();
  let startIndex = 0;

  for (const term of terms) {
    const index = lowerText.indexOf(term.toLowerCase());
    if (index >= 0) {
      startIndex = Math.max(0, index - 60);
      break;
    }
  }

  const excerpt = normalizedText.slice(startIndex, startIndex + 220).trim();
  let highlighted = escapeHtml(excerpt);

  for (const term of [...terms].sort((left, right) => right.length - left.length)) {
    if (!term) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    highlighted = highlighted.replace(
      new RegExp(escaped, "gi"),
      (match) => `<mark>${match}</mark>`,
    );
  }

  return highlighted;
}

export interface SearchCandidate {
  title: string;
  scoringText: string;
  searchEmbedding: string | null;
  searchEmbeddingModel: string | null;
}

export interface RankedCandidate<T> {
  candidate: T;
  rank: number;
  snippet: string;
}

function textForScoring(candidate: SearchCandidate): string {
  return [candidate.title, candidate.scoringText].filter(Boolean).join("\n\n");
}

const SCORING_CHUNK = 50;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export async function rankSearchCandidates<T extends SearchCandidate>(
  platform: Platform,
  query: string,
  queryEmbedding: number[] | null,
  candidates: T[],
  options: RankingOptions = {},
): Promise<RankedCandidate<T>[]> {
  const embeddingModel = platform.embedder.model;

  const scored: {
    candidate: T;
    text: string;
    keywordScore: number;
    similarity: number | null;
  }[] = [];

  for (const candidate of candidates) {
    if (scored.length > 0 && scored.length % SCORING_CHUNK === 0) {
      await yieldToEventLoop();
    }

    let similarity: number | null = null;
    if (queryEmbedding !== null && candidate.searchEmbeddingModel === embeddingModel) {
      const documentEmbedding = parseEmbedding(candidate.searchEmbedding);
      if (documentEmbedding) {
        similarity = cosineSimilarity(queryEmbedding, documentEmbedding);
      }
    }

    const text = textForScoring(candidate);
    scored.push({
      candidate,
      text,
      keywordScore: scoreKeywordOverlap(query, text),
      similarity,
    });
  }

  const threshold = semanticMatchThreshold(
    scored
      .map((item) => item.similarity)
      .filter((similarity): similarity is number => similarity !== null),
    options.strict ? STRICT_SEMANTIC_MARGIN : MIN_SEMANTIC_MARGIN,
  );
  const minKeywordScore = options.strict ? STRICT_MIN_KEYWORD_SCORE : 0;

  const ranked: RankedCandidate<T>[] = [];

  for (const { candidate, text, keywordScore, similarity } of scored) {
    if (ranked.length > 0 && ranked.length % SCORING_CHUNK === 0) {
      await yieldToEventLoop();
    }

    const semanticBoost = semanticRelevance(similarity, threshold);
    const hasKeywordMatch = keywordScore > 0 && keywordScore >= minKeywordScore;
    if (!hasKeywordMatch && semanticBoost === 0) {
      continue;
    }

    ranked.push({
      candidate,
      rank: scoreToRank(keywordScore + semanticBoost * SEMANTIC_RANKING_WEIGHT),
      snippet: buildSearchSnippet(query, text),
    });
  }

  return ranked.sort((left, right) => left.rank - right.rank);
}

export function rankKeywordMatch(
  query: string,
  text: string,
  options: RankingOptions = {},
): { rank: number; snippet: string } | null {
  const keywordScore = scoreKeywordOverlap(query, text);
  if (keywordScore === 0 || (options.strict && keywordScore < STRICT_MIN_KEYWORD_SCORE)) {
    return null;
  }

  return { rank: scoreToRank(keywordScore), snippet: buildSearchSnippet(query, text) };
}
