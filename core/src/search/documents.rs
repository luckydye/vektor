use std::collections::{HashMap, HashSet};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::{and_conditions, Row, SpaceStore};
use crate::documents::store::{
    fetch_metas_with_properties, fetch_properties_by_document as read_properties,
    file_row_to_document, DocumentMetaRow,
};
use crate::files::store::{filter_accessible_files, is_chat_reference, is_file_accessible};
use crate::params;
use crate::documents::properties::{DocumentProperties, DATE_FILTER_KEY, DOCUMENT_TYPE_FILTER_KEY};
use crate::documents::revisions::get_revision_content;
use crate::documents::stored_content::read_document_content;
use crate::documents::sql::non_archived_column_condition;
use crate::search::embedding::embed_search_query;
use crate::search::stats::record_search_scan;
use crate::search::ranking::{
    build_search_snippet, candidate_scoring_text, rank_keyword_match, CandidateText, RankingOptions,
    SearchRanker,
};
use crate::{Error, Result};
use crate::time;

#[derive(Debug, Clone, PartialEq)]
pub struct PropertyRangeFilter {
    pub key: String,
    pub from: Option<String>,
    pub before: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PropertyFilter {
    Value(PropertyValueFilter),
    Range(PropertyRangeFilter),
}

pub use crate::documents::properties::canonical_property_key;
use crate::documents::properties::{
    read_document_property_json as read_document_property,
    stored_value_to_text,
};

fn filter_date_re() -> &'static Regex {
    crate::static_regex!(
        r"^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$"
    )
}

pub fn parse_filter_date(value: &str) -> Option<i64> {
    if !filter_date_re().is_match(value) {
        return None;
    }
    time::parse_iso_ms(&value.replacen(' ', "T", 1))
}

fn parse_filter_bound(value: &Option<String>, unbounded: f64) -> Result<f64> {
    match value {
        None => Ok(unbounded),
        Some(text) => match parse_filter_date(text) {
            Some(time) => Ok(time as f64),
            None => Err(Error::invalid(format!("Invalid range filter bound: {}", text))),
        },
    }
}

pub use crate::documents::filters::{date_filter_window, in_date_windows, is_sql_comparable, DateWindow};
use crate::documents::filters::{
    document_filter_conditions, document_from_sql, DocumentFilters, PropertyRange, PropertyValueFilter,
    PROPERTY_KEY_SQL,
};
use crate::documents::properties::to_document_properties;
use crate::db::{json_list, LISTED};

pub use crate::files::store::FileRow;

pub use crate::documents::property_store::PropertyRow;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub id: String,
    pub slug: String,
    #[serde(rename = "type")]
    pub doc_type: Option<String>,
    pub current_rev: i64,
    pub published_rev: Option<i64>,
    pub change_seq: i64,
    pub properties: DocumentProperties,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
    pub parent_id: Option<String>,
    pub readonly: bool,
    pub archived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size: Option<i64>,
    pub rank: f64,
    pub snippet: String,
}

fn file_search_result(f: &FileRow, rank: f64, snippet: String) -> SearchResult {
    let doc = file_row_to_document(f);
    SearchResult {
        id: doc.id,
        slug: doc.slug,
        doc_type: doc.document_type,
        current_rev: 0,
        published_rev: None,
        change_seq: 0,
        properties: doc.properties,
        created_at: doc.created_at,
        updated_at: doc.updated_at,
        created_by: String::new(),
        parent_id: None,
        readonly: true,
        archived: false,
        file_url: doc.file_url,
        file_size: doc.file_size,
        rank,
        snippet,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentIndexSource {
    pub content: String,
    pub properties: Vec<PropertyRow>,
    pub files: Vec<FileRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentIndex {
    pub search_text: String,
    pub search_embedding: String,
    pub search_embedding_model: String,
    pub search_updated_at: i64,
}

pub(crate) async fn read_document_type(
    s: &SpaceStore,
    document_id: &str,
) -> Result<Option<Option<String>>> {
    s.db.query_opt("SELECT type FROM document WHERE id = ?", params![document_id], |r| {
        r.opt_string(0)
    })
    .await
}

pub(crate) async fn read_document_index_source(
    s: &SpaceStore,
    document_id: &str,
    include_content: bool,
) -> Result<Option<DocumentIndexSource>> {
    let sql = if include_content {
        "SELECT content, content_key FROM document WHERE id = ?"
    } else {
        "SELECT '', NULL FROM document WHERE id = ?"
    };
    let doc = s
        .db
        .query_opt(sql, params![document_id], |r| Ok((r.string(0)?, r.opt_string(1)?)))
        .await?;
    let (content, content_key) = match doc {
        Some(doc) => doc,
        None => return Ok(None),
    };

    let content = read_document_content(s, &content, content_key.as_deref()).await?;
    let properties = s
        .db
        .query_all(
            &format!("SELECT {} FROM property WHERE document_id = ?", PropertyRow::COLUMNS),
            params![document_id],
            PropertyRow::from_row,
        )
        .await?;
    let files = s
        .db
        .query_all(
            &format!("SELECT {} FROM file WHERE reference_id = ?", FileRow::COLUMNS),
            params![document_id],
            FileRow::from_row,
        )
        .await?;
    Ok(Some(DocumentIndexSource { content, properties, files }))
}

pub(crate) async fn write_document_index(
    s: &SpaceStore,
    document_id: &str,
    index: &DocumentIndex,
) -> Result<()> {
    s.db.execute(
        "UPDATE document SET search_text = ?, search_embedding = ?, search_embedding_model = ?, search_updated_at = ? WHERE id = ?",
        params![
            index.search_text.as_str(),
            index.search_embedding.as_str(),
            index.search_embedding_model.as_str(),
            index.search_updated_at,
            document_id
        ],
    )
    .await?;
    Ok(())
}

pub(crate) async fn read_indexable_document_ids(s: &SpaceStore) -> Result<Vec<String>> {
    s.db.query_all("SELECT id FROM document", params![], |r| r.string(0)).await
}

pub(crate) async fn read_stale_index_document_ids(
    s: &SpaceStore,
    embedding_model: &str,
) -> Result<Vec<String>> {
    s.db.query_all(
        "SELECT id FROM document WHERE (search_embedding IS NULL OR search_text IS NULL OR search_embedding_model IS NULL OR search_embedding_model != ? OR search_updated_at IS NULL OR search_updated_at < updated_at) AND CAST(archived AS INTEGER) = 0",
        params![embedding_model],
        |r| r.string(0),
    )
    .await
}

pub fn encode_search_cursor(index: usize) -> String {
    URL_SAFE_NO_PAD.encode(format!("{{\"i\":{}}}", index))
}

pub fn decode_search_cursor(cursor: &str) -> Option<usize> {
    let bytes = URL_SAFE_NO_PAD.decode(cursor).ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let index = parsed.get("i")?.as_f64()?;
    if index.is_nan() {
        return None;
    }
    Some(if index < 0.0 { 0 } else { index as usize })
}

const SCORING_TEXT_LIMIT: i64 = 8000;

#[derive(Default)]
struct PageData {
    documents: HashMap<String, DocumentMetaRow>,
    properties: HashMap<String, DocumentProperties>,
}

async fn read_page_data(s: &SpaceStore, document_ids: &[String]) -> Result<PageData> {
    let (rows, properties) = fetch_metas_with_properties(s, document_ids).await?;
    Ok(PageData {
        documents: rows.into_iter().map(|row| (row.id.clone(), row)).collect(),
        properties,
    })
}

#[derive(Debug, Clone, Default)]
pub struct SearchDocumentsOptions {
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    pub filters: Vec<PropertyFilter>,
    pub parent_id: Option<String>,
    pub strict: bool,
    pub include_drafts: bool,
    /// The query's vector from `Platform::embed_query`; without it the search embeds the query itself.
    pub query_embedding: Option<Vec<f64>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub results: Vec<SearchResult>,
    pub next_cursor: Option<String>,
}

struct RawResult {
    id: String,
    doc_type: Option<String>,
    user_id: String,
    parent_id: Option<String>,
    created_at: i64,
    updated_at: i64,
    rank: f64,
    snippet: String,
    file: Option<FileRow>,
}

struct FilterRule {
    type_filters: Vec<PropertyValueFilter>,
    property_filters: Vec<PropertyValueFilter>,
    range_filters: Vec<PropertyRange>,
}

impl FilterRule {
    fn property_keys(&self) -> Vec<String> {
        let values = self.property_filters.iter().map(|f| &f.key);
        values.chain(self.range_filters.iter().map(|f| &f.key)).map(|key| canonical_property_key(key)).collect()
    }

    fn matches(&self, properties: &DocumentProperties, doc_type: Option<&str>) -> bool {
        for filter in &self.type_filters {
            let normalized = match doc_type {
                Some(t) if !t.is_empty() => t,
                _ => "document",
            };
            match &filter.value {
                None => continue,
                Some(expected) => {
                    if normalized.to_lowercase() != expected.to_lowercase() {
                        return false;
                    }
                }
            }
        }
        Self::matches_properties(properties, self.property_filters.iter(), &self.range_filters)
    }

    fn matches_residual(&self, properties: &DocumentProperties) -> bool {
        Self::matches_properties(
            properties,
            self.property_filters.iter().filter(|f| !is_sql_comparable(f)),
            &self.range_filters,
        )
    }

    fn matches_properties<'a>(
        properties: &DocumentProperties,
        value_filters: impl Iterator<Item = &'a PropertyValueFilter>,
        range_filters: &[PropertyRange],
    ) -> bool {
        for filter in value_filters {
            let value = read_document_property(properties, &filter.key);
            match &filter.value {
                None => match value {
                    None => return false,
                    Some(Value::String(s)) if s.is_empty() => return false,
                    Some(Value::Array(items)) if items.is_empty() => return false,
                    Some(_) => {}
                },
                Some(expected) => {
                    let value = match value {
                        None => return false,
                        Some(value) => value,
                    };
                    let expected = expected.to_lowercase();
                    let matched = match value {
                        Value::Array(items) => items.iter().any(|item| {
                            item.as_str().map(|s| s.to_lowercase() == expected).unwrap_or(false)
                        }),
                        Value::String(s) => s.to_lowercase() == expected,
                        _ => false,
                    };
                    if !matched {
                        return false;
                    }
                }
            }
        }
        for filter in range_filters {
            let value = read_document_property(properties, &filter.key);
            let texts: Vec<&str> = match value {
                None => Vec::new(),
                Some(Value::Array(items)) => items.iter().filter_map(|i| i.as_str()).collect(),
                Some(Value::String(s)) => vec![s.as_str()],
                Some(_) => Vec::new(),
            };
            let in_range = texts.iter().any(|text| match parse_filter_date(text) {
                Some(time) => (time as f64) >= filter.from && (time as f64) < filter.before,
                None => false,
            });
            if !in_range {
                return false;
            }
        }
        true
    }
}

struct FilterSearch<'a> {
    readable: Option<&'a HashSet<String>>,
    start_index: usize,
    limit: usize,
    parent_id: Option<&'a str>,
    rule: &'a FilterRule,
    date_windows: &'a [DateWindow],
    exclude_files: bool,
}

struct FilterPage {
    rows: Vec<RawResult>,
    total: usize,
    page: PageData,
}

fn filter_raw_row(r: &Row) -> Result<RawResult> {
    Ok(RawResult {
        id: r.string(0)?,
        doc_type: r.opt_string(1)?,
        user_id: r.string(2)?,
        parent_id: r.opt_string(3)?,
        created_at: r.opt_ts(4)?.unwrap_or(0),
        updated_at: r.opt_ts(5)?.unwrap_or(0),
        rank: 0.0,
        snippet: r.opt_string(6)?.unwrap_or_default(),
        file: None,
    })
}

const FILTER_DOCUMENT_COLUMNS: &str =
    "d.id, d.type, d.created_by, d.parent_id, d.created_at, d.updated_at, substr(d.content, 1, 200)";

async fn filter_rows_in_order(s: &SpaceStore, ids: &[String]) -> Result<Vec<RawResult>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let json = serde_json::to_string(ids).unwrap_or_else(|_| "[]".to_owned());
    let rows = s
        .db
        .query_all(
            &format!("SELECT {FILTER_DOCUMENT_COLUMNS} FROM document d WHERE d.id IN (SELECT value FROM json_each(?))"),
            params![json],
            filter_raw_row,
        )
        .await?;
    let mut by_id: HashMap<String, RawResult> = rows.into_iter().map(|row| (row.id.clone(), row)).collect();
    Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
}

async fn search_by_filters(s: &SpaceStore, search: &FilterSearch<'_>) -> Result<FilterPage> {
    let sql_filters: Vec<&PropertyValueFilter> =
        search.rule.property_filters.iter().filter(|f| is_sql_comparable(f)).collect();
    let residual_filters: Vec<&PropertyValueFilter> =
        search.rule.property_filters.iter().filter(|f| !is_sql_comparable(f)).collect();
    let settled_here = !search.rule.range_filters.is_empty() || !residual_filters.is_empty();

    let filters = DocumentFilters {
        readable: search.readable.cloned(),
        parent_id: search.parent_id.map(str::to_string),
        type_filters: search.rule.type_filters.clone(),
        property_filters: sql_filters.into_iter().cloned().collect(),
        property_ranges: search.rule.range_filters.clone(),
        required_keys: residual_filters.iter().map(|f| f.key.clone()).collect(),
        date_windows: search.date_windows.to_vec(),
    };
    let from = document_from_sql(&filters);
    let (where_sql, where_params) = and_conditions(document_filter_conditions(&filters));

    let include_files = !search.exclude_files && search.parent_id.is_none();

    let documents: Vec<RawResult>;
    let document_total: usize;
    let page: PageData;
    if settled_here {
        let mut needed_keys: Vec<String> = Vec::new();
        for key in search
            .rule
            .range_filters
            .iter()
            .map(|f| &f.key)
            .chain(residual_filters.iter().map(|f| &f.key))
        {
            let key = canonical_property_key(key);
            if !needed_keys.contains(&key) {
                needed_keys.push(key);
            }
        }
        let mut candidate_params = params![json_list(&needed_keys)];
        candidate_params.extend(where_params);

        let candidates = s
            .db
            .query_all(
                &format!(
                    "SELECT d.id, p.key, p.value FROM {from} \
                     LEFT JOIN property p INDEXED BY property_document_id_key_unique \
                       ON p.document_id = d.id AND {PROPERTY_KEY_SQL} IN ({LISTED}) \
                     WHERE {where_sql} ORDER BY d.updated_at DESC, d.id"
                ),
                candidate_params,
                |r| Ok((r.string(0)?, r.opt_string(1)?, r.opt_string(2)?)),
            )
            .await?;

        let mut settled: Vec<String> = Vec::new();
        for rows in candidates.chunk_by(|a, b| a.0 == b.0) {
            let properties = to_document_properties(
                rows.iter().filter_map(|(_, key, value)| Some((key.as_deref()?, value.as_deref().unwrap_or_default()))),
            );
            if search.rule.matches_residual(&properties) {
                settled.push(rows[0].0.clone());
            }
        }
        document_total = settled.len();
        let ids: Vec<String> = settled.into_iter().skip(search.start_index).take(search.limit).collect();
        documents = filter_rows_in_order(s, &ids).await?;
        let page_ids: Vec<String> = documents.iter().map(|row| row.id.clone()).collect();
        page = read_page_data(s, &page_ids).await?;
    } else {
        let mut page_params = where_params.clone();
        page_params.extend(params![search.limit + 1, search.start_index]);
        let mut ids: Vec<String> = s
            .db
            .query_all(
                &format!("SELECT d.id FROM {from} WHERE {where_sql} ORDER BY d.updated_at DESC, d.id LIMIT ? OFFSET ?"),
                page_params,
                |r| r.string(0),
            )
            .await?;
        document_total = if ids.is_empty() && search.start_index > 0 && include_files {
            s.db
                .query_scalar_i64(&format!("SELECT count(*) FROM {from} WHERE {where_sql}"), where_params)
                .await?
                .unwrap_or(0)
                .max(0) as usize
        } else {
            search.start_index + ids.len()
        };
        ids.truncate(search.limit);
        documents = filter_rows_in_order(s, &ids).await?;
        let page_ids: Vec<String> = documents.iter().map(|row| row.id.clone()).collect();
        page = read_page_data(s, &page_ids).await?;
    }

    let files = if include_files { filter_files(s, search).await? } else { Vec::new() };
    let files_start = search.start_index.saturating_sub(document_total);
    let files_end = files.len().min(files_start + search.limit.saturating_sub(documents.len()));
    let total = document_total + files.len();
    let file_page: Vec<RawResult> =
        files.into_iter().skip(files_start).take(files_end.saturating_sub(files_start)).collect();

    let mut rows = documents;
    rows.extend(file_page);
    Ok(FilterPage { rows, total, page })
}

async fn filter_files(s: &SpaceStore, search: &FilterSearch<'_>) -> Result<Vec<RawResult>> {
    if search.exclude_files || search.parent_id.is_some() {
        return Ok(Vec::new());
    }
    let unfilterable = search
        .rule
        .property_filters
        .iter()
        .map(|f| &f.key)
        .chain(search.rule.range_filters.iter().map(|f| &f.key))
        .any(|key| !matches!(canonical_property_key(key).as_str(), "title" | "mimetype"));
    if unfilterable {
        return Ok(Vec::new());
    }
    let rows = s
        .db
        .query_all(
            "SELECT path, reference_id, original_name, mime_type, size, width, height, url, updated_at, NULL FROM file",
            params![],
            FileRow::from_row,
        )
        .await?;
    // Files uploaded to chat sessions belong to the conversation, not the space's content.
    let rows = rows
        .into_iter()
        .filter(|f| !f.reference_id.as_deref().is_some_and(is_chat_reference))
        .collect::<Vec<_>>();
    let mut results: Vec<RawResult> = Vec::new();
    for f in filter_accessible_files(rows, search.readable, None, true) {
        let updated = f.updated_at.unwrap_or(0);
        if !in_date_windows(updated as f64 * 1000.0, search.date_windows) {
            continue;
        }
        if !search.rule.matches(&file_row_to_document(&f).properties, Some("file")) {
            continue;
        }
        results.push(RawResult {
            id: f.path.clone(),
            doc_type: Some("file".to_string()),
            user_id: String::new(),
            parent_id: None,
            created_at: updated,
            updated_at: updated,
            rank: 0.0,
            snippet: String::new(),
            file: Some(f),
        });
    }
    Ok(results)
}

struct Candidate {
    id: String,
    doc_type: Option<String>,
    user_id: String,
    parent_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

fn candidate_title(stored_title: Option<String>) -> String {
    match stored_title {
        Some(stored) if !stored.is_empty() => stored_value_to_text(&stored),
        _ => String::new(),
    }
}

fn truncate_scoring_text(text: &str) -> &str {
    let limit = SCORING_TEXT_LIMIT as usize;
    match text.char_indices().nth(limit) {
        Some((idx, _)) => &text[..idx],
        None => text,
    }
}

/// Scores every live document row by row. Holding all rows first costs the full embedding and
/// text column of the space per query (hundreds of MB in large spaces).
async fn rank_candidates(
    s: &SpaceStore,
    ranker: &mut SearchRanker<'_, Candidate>,
    include_drafts: bool,
) -> Result<()> {
    let sql = format!(
        "SELECT d.id, d.type, title.value, substr(coalesce(d.search_text, d.content), 1, ?), d.search_embedding, d.search_embedding_model, d.created_by, d.parent_id, d.created_at, d.updated_at, d.published_rev FROM document d LEFT JOIN property title ON title.document_id = d.id AND title.key = 'title' WHERE {}",
        non_archived_column_condition("d.archived")
    );
    let mut candidates: u64 = 0;
    let mut embedding_bytes: u64 = 0;
    let mut published_candidates: Vec<(Candidate, String, i64)> = Vec::new();
    s.db.query_all(&sql, params![SCORING_TEXT_LIMIT], |r| {
        let title = candidate_title(r.opt_string(2)?);
        let scoring_text = r.opt_string(3)?.unwrap_or_default();
        let embedding = r.opt_string(4)?;
        let embedding_model = r.opt_string(5)?;
        let published_rev = r.opt_i64(10)?;
        candidates += 1;
        let candidate = Candidate {
            id: r.string(0)?,
            doc_type: r.opt_string(1)?,
            user_id: r.string(6)?,
            parent_id: r.opt_string(7)?,
            created_at: r.opt_ts(8)?.unwrap_or(0),
            updated_at: r.opt_ts(9)?.unwrap_or(0),
        };
        if !include_drafts {
            if let Some(rev) = published_rev {
                published_candidates.push((candidate, title, rev));
                return Ok(());
            }
        }
        embedding_bytes += embedding.as_ref().map_or(0, |embedding| embedding.len() as u64);
        ranker.push(
            candidate,
            CandidateText {
                title: &title,
                scoring_text: &scoring_text,
                embedding: embedding.as_deref(),
                embedding_model: embedding_model.as_deref(),
            },
        );
        Ok(())
    })
    .await?;
    for (candidate, title, rev) in published_candidates {
        let content = get_revision_content(s, &candidate.id, rev).await?.unwrap_or_default();
        let scoring_text = truncate_scoring_text(&content);
        ranker.push(
            candidate,
            CandidateText {
                title: &title,
                scoring_text,
                embedding: None,
                embedding_model: None,
            },
        );
    }
    record_search_scan(candidates, embedding_bytes);
    Ok(())
}

/// Cuts the snippets of the returned document rows from the same text they were scored on.
/// Rows whose document was deleted since ranking are dropped.
async fn attach_document_snippets(
    s: &SpaceStore,
    query: &str,
    rows: &mut Vec<RawResult>,
    include_drafts: bool,
) -> Result<()> {
    let ids: Vec<String> = rows.iter().filter(|r| r.file.is_none()).map(|r| r.id.clone()).collect();
    if ids.is_empty() {
        return Ok(());
    }
    let sql = format!(
        "SELECT d.id, title.value, substr(coalesce(d.search_text, d.content), 1, {SCORING_TEXT_LIMIT}), d.published_rev FROM document d LEFT JOIN property title ON title.document_id = d.id AND title.key = 'title' WHERE d.id IN ({{ids}})"
    );
    let raw_rows: Vec<(String, String, String, Option<i64>)> = s
        .db
        .query_all_in(&sql, &ids, |r| {
            Ok((
                r.string(0)?,
                candidate_title(r.opt_string(1)?),
                r.opt_string(2)?.unwrap_or_default(),
                r.opt_i64(3)?,
            ))
        })
        .await?;
    let mut texts: HashMap<String, String> = HashMap::with_capacity(raw_rows.len());
    for (id, title, draft_text, published_rev) in raw_rows {
        let body = if !include_drafts {
            if let Some(rev) = published_rev {
                get_revision_content(s, &id, rev).await?.unwrap_or_default()
            } else {
                draft_text
            }
        } else {
            draft_text
        };
        texts.insert(id, candidate_scoring_text(&title, truncate_scoring_text(&body)));
    }
    rows.retain_mut(|row| {
        if row.file.is_some() {
            return true;
        }
        let Some(text) = texts.remove(&row.id) else { return false };
        row.snippet = build_search_snippet(query, &text);
        true
    });
    Ok(())
}

pub(crate) async fn search_documents(
    s: &SpaceStore,
    doc_ids: Option<&[String]>,
    query: &str,
    options: &SearchDocumentsOptions,
) -> Result<SearchPage> {
    let limit = options.limit.unwrap_or(20);
    let has_query = !query.trim().is_empty();
    let parent_id = options.parent_id.as_deref();
    let has_filters = !options.filters.is_empty() || parent_id.is_some();
    let empty_page = SearchPage { results: Vec::new(), next_cursor: None };

    if (!has_query && !has_filters) || matches!(doc_ids, Some(ids) if ids.is_empty()) {
        return Ok(empty_page);
    }

    let mut value_filters: Vec<PropertyValueFilter> = Vec::new();
    let mut range_filters: Vec<PropertyRange> = Vec::new();
    for filter in &options.filters {
        match filter {
            PropertyFilter::Value(f) => value_filters.push(f.clone()),
            PropertyFilter::Range(f) => range_filters.push(PropertyRange {
                key: f.key.clone(),
                from: parse_filter_bound(&f.from, f64::NEG_INFINITY)?,
                before: parse_filter_bound(&f.before, f64::INFINITY)?,
            }),
        }
    }
    let type_filters: Vec<PropertyValueFilter> =
        value_filters.iter().filter(|f| f.key == DOCUMENT_TYPE_FILTER_KEY).cloned().collect();
    let date_filters: Vec<&PropertyValueFilter> =
        value_filters.iter().filter(|f| f.key == DATE_FILTER_KEY).collect();
    let property_filters: Vec<PropertyValueFilter> = value_filters
        .iter()
        .filter(|f| f.key != DOCUMENT_TYPE_FILTER_KEY && f.key != DATE_FILTER_KEY)
        .cloned()
        .collect();

    let has_property_or_type_filters =
        !type_filters.is_empty() || !property_filters.is_empty() || !range_filters.is_empty();
    let needs_properties = !property_filters.is_empty() || !range_filters.is_empty();
    let exclude_files =
        type_filters.iter().any(|f| matches!(&f.value, Some(v) if v != "file"));
    let rule = FilterRule { type_filters, property_filters, range_filters };

    let readable: Option<HashSet<String>> = doc_ids.map(|ids| ids.iter().cloned().collect());

    let now = s.now_ms();
    let date_windows: Vec<DateWindow> = date_filters
        .iter()
        .filter_map(|filter| date_filter_window(filter.value.as_deref(), now))
        .collect();

    let start_index = match &options.cursor {
        Some(cursor) => decode_search_cursor(cursor).unwrap_or(0),
        None => 0,
    };

    if !has_query {
        let page = search_by_filters(
            s,
            &FilterSearch {
                readable: readable.as_ref(),
                start_index,
                limit,
                parent_id,
                rule: &rule,
                date_windows: &date_windows,
                exclude_files,
            },
        )
        .await?;
        let results = to_search_results(s, page.rows, Some(page.page)).await?;
        let next_cursor = if start_index + limit < page.total {
            Some(encode_search_cursor(start_index + limit))
        } else {
            None
        };
        return Ok(SearchPage { results, next_cursor });
    }

    let embedder = s.deps().embedder.as_deref();
    let query_embedding = match (&options.query_embedding, embedder) {
        (Some(given), _) => Some(given.clone()),
        (None, Some(embedder)) => Some(embed_search_query(embedder, query).await?),
        (None, None) => None,
    };

    let mut ranker = SearchRanker::new(
        embedder.map_or("", |embedder| embedder.model()),
        query,
        query_embedding.as_deref(),
        RankingOptions { strict: options.strict },
    );
    rank_candidates(s, &mut ranker, options.include_drafts).await?;
    let ranked = ranker.finish();

    let mut all_raw: Vec<RawResult> = ranked
        .into_iter()
        .map(|ranked| RawResult {
            id: ranked.candidate.id,
            doc_type: ranked.candidate.doc_type,
            user_id: ranked.candidate.user_id,
            parent_id: ranked.candidate.parent_id,
            created_at: ranked.candidate.created_at,
            updated_at: ranked.candidate.updated_at,
            rank: ranked.rank,
            snippet: String::new(),
            file: None,
        })
        .collect();

    if !exclude_files {
        let indexed_files = s
            .db
            .query_all(
                "SELECT path, reference_id, original_name, mime_type, size, width, height, url, updated_at, substr(extracted_text, 1, ?) FROM file",
                params![SCORING_TEXT_LIMIT],
                FileRow::from_row,
            )
            .await?;

        for f in indexed_files {
            if f.reference_id.as_deref().is_some_and(is_chat_reference) {
                continue;
            }
            let text: Vec<&str> = [f.original_name.as_deref(), f.extracted_text.as_deref()]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .collect();
            let found = rank_keyword_match(
                query,
                &text.join("\n"),
                &RankingOptions { strict: options.strict },
            );
            let found = match found {
                Some(found) => found,
                None => continue,
            };
            let updated = f.updated_at.unwrap_or(0);
            all_raw.push(RawResult {
                id: f.path.clone(),
                doc_type: Some("file".to_string()),
                user_id: String::new(),
                parent_id: None,
                created_at: updated,
                updated_at: updated,
                rank: found.rank,
                snippet: found.snippet,
                file: Some(f),
            });
        }

        all_raw.sort_by(|a, b| a.rank.partial_cmp(&b.rank).unwrap_or(std::cmp::Ordering::Equal));
    }

    let mut accessible: Vec<RawResult> = all_raw
        .into_iter()
        .filter(|r| match &r.file {
            Some(file) => is_file_accessible(file, readable.as_ref(), None, true),
            None => readable.as_ref().map_or(true, |set| set.contains(&r.id)),
        })
        .collect();

    if let Some(parent_id) = parent_id {
        accessible.retain(|r| r.parent_id.as_deref() == Some(parent_id));
    }

    if !date_windows.is_empty() {
        accessible.retain(|r| in_date_windows(r.updated_at as f64 * 1000.0, &date_windows));
    }

    if has_property_or_type_filters && !accessible.is_empty() {
        let by_document = if needs_properties {
            let ids: Vec<String> =
                accessible.iter().filter(|r| r.file.is_none()).map(|r| r.id.clone()).collect();
            read_properties(s, &ids, &rule.property_keys()).await?
        } else {
            HashMap::new()
        };
        let empty = DocumentProperties::new();

        accessible.retain(|row| match &row.file {
            Some(file) => rule.matches(&file_row_to_document(file).properties, Some("file")),
            None => rule.matches(by_document.get(&row.id).unwrap_or(&empty), row.doc_type.as_deref()),
        });
    }

    let total = accessible.len();
    let mut page_rows: Vec<RawResult> = accessible.into_iter().skip(start_index).take(limit).collect();
    attach_document_snippets(s, query, &mut page_rows, options.include_drafts).await?;
    let results = to_search_results(s, page_rows, None).await?;
    let next_cursor = if start_index + limit < total {
        Some(encode_search_cursor(start_index + limit))
    } else {
        None
    };
    Ok(SearchPage { results, next_cursor })
}

async fn to_search_results(
    s: &SpaceStore,
    raw_results: Vec<RawResult>,
    known_page: Option<PageData>,
) -> Result<Vec<SearchResult>> {
    let page = match known_page {
        Some(page) => page,
        None => {
            let page_ids: Vec<String> =
                raw_results.iter().filter(|r| r.file.is_none()).map(|r| r.id.clone()).collect();
            read_page_data(s, &page_ids).await?
        }
    };
    let PageData { documents: documents_by_id, properties: mut properties_by_document } = page;

    let mut results: Vec<SearchResult> = Vec::with_capacity(raw_results.len());
    for row in raw_results {
        if let Some(file) = &row.file {
            results.push(file_search_result(file, row.rank, row.snippet));
            continue;
        }

        let properties = properties_by_document.remove(&row.id).unwrap_or_default();
        let doc = documents_by_id.get(&row.id);

        results.push(SearchResult {
            id: row.id.clone(),
            slug: doc.map(|d| d.slug.clone()).unwrap_or_default(),
            doc_type: doc.and_then(|d| d.document_type.clone()),
            current_rev: doc.map(|d| d.current_rev).unwrap_or(0),
            published_rev: doc.and_then(|d| d.published_rev).filter(|rev| *rev != 0),
            change_seq: doc.map(|d| d.change_seq).unwrap_or(0),
            properties,
            created_at: row.created_at,
            updated_at: row.updated_at,
            created_by: row.user_id,
            parent_id: doc.and_then(|d| d.parent_id.clone()).filter(|id| !id.is_empty()),
            readonly: doc.map(|d| d.readonly).unwrap_or(false),
            archived: doc.map(|d| d.archived).unwrap_or(false),
            file_url: None,
            file_size: None,
            rank: row.rank,
            snippet: row.snippet,
        });
    }

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_roundtrip_matches_ts_encoding() {
        assert_eq!(encode_search_cursor(40), "eyJpIjo0MH0");
        assert_eq!(decode_search_cursor("eyJpIjo0MH0"), Some(40));
        assert_eq!(decode_search_cursor("!!"), None);
        assert_eq!(decode_search_cursor(&URL_SAFE_NO_PAD.encode("{\"i\":\"x\"}")), None);
    }

    #[test]
    fn parses_filter_dates() {
        assert_eq!(parse_filter_date("1970-01-02"), Some(86_400_000));
        assert_eq!(parse_filter_date("2024-01-05T10:30:15.250Z"), Some(1_704_450_615_250));
        assert_eq!(parse_filter_date("2024-01-05 10:30+01:00"), Some(1_704_447_000_000));
        assert_eq!(parse_filter_date("2024-02-30"), None);
        assert_eq!(parse_filter_date("yesterday"), None);
        assert_eq!(parse_filter_date("2024-1-5"), None);
    }

    #[test]
    fn date_windows() {
        let now = 1_704_450_615_250;
        let today = date_filter_window(Some("today"), now).unwrap();
        assert_eq!(today.from, 1_704_412_800_000.0);
        assert!(today.before.is_infinite());
        let range = date_filter_window(Some("2024-01-01/2024-01-02"), now).unwrap();
        assert_eq!(range.from, 1_704_067_200_000.0);
        assert_eq!(range.before, 1_704_240_000_000.0);
        assert!(date_filter_window(Some("nonsense"), now).is_none());
        assert!(date_filter_window(None, now).is_none());
        assert!(in_date_windows(5.0, &[DateWindow { from: 1.0, before: 6.0 }]));
        assert!(!in_date_windows(6.0, &[DateWindow { from: 1.0, before: 6.0 }]));
    }

    #[test]
    fn stored_values() {
        assert_eq!(canonical_property_key(" Status "), "status");
        assert_eq!(canonical_property_key("_Type"), "_Type");
    }

    fn props(entries: &[(&str, Value)]) -> DocumentProperties {
        let mut map = DocumentProperties::new();
        for (k, v) in entries {
            map.insert((*k).to_string(), v.clone());
        }
        map
    }

    #[test]
    fn rule_matches_types_properties_and_ranges() {
        let rule = FilterRule {
            type_filters: vec![PropertyValueFilter {
                key: "_type".into(),
                value: Some("Record".into()),
            }],
            property_filters: vec![
                PropertyValueFilter { key: "status".into(), value: Some("OPEN".into()) },
                PropertyValueFilter { key: "tags".into(), value: None },
            ],
            range_filters: vec![PropertyRange {
                key: "due".into(),
                from: 0.0,
                before: 86_400_000.0 * 2.0,
            }],
        };
        let good = props(&[
            ("Status", Value::String("open".into())),
            ("tags", Value::Array(vec![Value::String("x".into())])),
            ("due", Value::String("1970-01-02".into())),
        ]);
        assert!(rule.matches(&good, Some("record")));
        assert!(!rule.matches(&good, None));
        let empty_tags = props(&[
            ("status", Value::String("open".into())),
            ("tags", Value::Array(vec![])),
            ("due", Value::String("1970-01-02".into())),
        ]);
        assert!(!rule.matches(&empty_tags, Some("record")));
        let late = props(&[
            ("status", Value::String("open".into())),
            ("tags", Value::String("x".into())),
            ("due", Value::String("1970-01-03".into())),
        ]);
        assert!(!rule.matches(&late, Some("record")));
    }

    fn value_filter(key: &str, value: Option<&str>) -> PropertyFilter {
        PropertyFilter::Value(PropertyValueFilter { key: key.into(), value: value.map(Into::into) })
    }

    fn ids(page: &SearchPage) -> Vec<&str> {
        page.results.iter().map(|r| r.id.as_str()).collect()
    }

    #[tokio::test]
    async fn parent_listing_pages_without_a_count() {
        use crate::documents::store::test_support::*;
        let (_dir, s) = temp_space_store().await;
        insert_document(&s, "parent", None, 1).await;
        for (id, updated) in [("c1", 30), ("c2", 20), ("c3", 10)] {
            insert_document(&s, id, Some("parent"), updated).await;
            insert_property(&s, id, "title", id, None).await;
        }
        let options = SearchDocumentsOptions {
            limit: Some(2),
            parent_id: Some("parent".into()),
            ..Default::default()
        };
        let first = search_documents(&s, None, "", &options).await.unwrap();
        assert_eq!(ids(&first), vec!["c1", "c2"]);
        assert_eq!(first.results[0].properties.get("title").and_then(Value::as_str), Some("c1"));
        assert_eq!(first.results[0].slug, "slug-c1");
        let cursor = first.next_cursor.clone().expect("a next page");

        let second = search_documents(
            &s,
            None,
            "",
            &SearchDocumentsOptions { cursor: Some(cursor), ..options.clone() },
        )
        .await
        .unwrap();
        assert_eq!(ids(&second), vec!["c3"]);
        assert_eq!(second.next_cursor, None);

        let exact = search_documents(
            &s,
            None,
            "",
            &SearchDocumentsOptions { limit: Some(3), ..options },
        )
        .await
        .unwrap();
        assert_eq!(exact.results.len(), 3);
        assert_eq!(exact.next_cursor, None);
    }

    #[tokio::test]
    async fn residual_filters_settle_over_joined_candidate_properties() {
        use crate::documents::store::test_support::*;
        let (_dir, s) = temp_space_store().await;
        insert_document(&s, "a", None, 30).await;
        insert_document(&s, "b", None, 20).await;
        insert_document(&s, "c", None, 10).await;
        insert_property(&s, "a", "Status", "Über", None).await;
        insert_property(&s, "a", "title", "A", None).await;
        insert_property(&s, "b", "status", "über", None).await;
        insert_property(&s, "b", "due", "2024-01-05", None).await;
        insert_property(&s, "c", "status", "other", None).await;
        s.db.execute(
            "INSERT INTO file (path, original_name, mime_type, updated_at) VALUES ('ab/x.png', 'x.png', 'image/png', 5)",
            params![],
        )
        .await
        .unwrap();

        let options = SearchDocumentsOptions {
            filters: vec![value_filter("status", Some("ÜBER"))],
            ..Default::default()
        };
        let page = search_documents(&s, None, "", &options).await.unwrap();
        assert_eq!(ids(&page), vec!["a", "b"]);
        assert_eq!(page.results[0].properties.get("title").and_then(Value::as_str), Some("A"));

        let ranged = SearchDocumentsOptions {
            filters: vec![
                value_filter("status", Some("ÜBER")),
                PropertyFilter::Range(PropertyRangeFilter {
                    key: "due".into(),
                    from: Some("2024-01-05".into()),
                    before: Some("2024-01-06".into()),
                }),
            ],
            ..Default::default()
        };
        let page = search_documents(&s, None, "", &ranged).await.unwrap();
        assert_eq!(ids(&page), vec!["b"]);

        let titled = SearchDocumentsOptions {
            filters: vec![value_filter("title", Some("x.png"))],
            ..Default::default()
        };
        let page = search_documents(&s, None, "", &titled).await.unwrap();
        assert_eq!(ids(&page), vec!["ab/x.png"]);
    }

    #[test]
    fn builds_conditions_in_param_order() {
        let filters = DocumentFilters {
            readable: None,
            parent_id: Some("p1".into()),
            type_filters: vec![PropertyValueFilter { key: "_type".into(), value: Some("Doc".into()) }],
            property_filters: vec![],
            property_ranges: vec![],
            required_keys: vec!["Due".into()],
            date_windows: vec![DateWindow { from: 2000.0, before: f64::INFINITY }],
        };
        let conditions = document_filter_conditions(&filters);
        let (sql, params) = and_conditions(conditions);
        assert_eq!(sql.matches('?').count(), params.len());
        assert!(sql.starts_with("(CAST(d.archived AS INTEGER) = 0) AND "));
    }
}
