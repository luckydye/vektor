//! The space's write counter, and the one door every document write goes
//! through. Port of `server/src/db/space/changeSeq.ts`.
//!
//! `document.change_seq` is the document's entity tag. It only works while every
//! write moves it, so writers call [`touch_document`] rather than updating the row.

use std::sync::atomic::Ordering;

use crate::db::state::ChangeCounters;

use crate::documents::stored_content::{
    content_columns, delete_spilled_content, StoredDocumentContent,
};
use crate::db::{placeholders, IntoValue, Params, SpaceStore};
use crate::{params, Error, Result};

/// `{ ok: true, changeSeq } | { ok: false }`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentWriteResult {
    Written { change_seq: i64 },
    NotWritten,
}

impl DocumentWriteResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, DocumentWriteResult::Written { .. })
    }

    pub fn change_seq(&self) -> Option<i64> {
        match self {
            DocumentWriteResult::Written { change_seq } => Some(*change_seq),
            DocumentWriteResult::NotWritten => None,
        }
    }
}

/// Different answers, and different status codes.
#[derive(Debug, Clone, PartialEq)]
pub enum DocumentWriteOutcome<T> {
    Ok(T),
    Missing,
    Conflict,
}

/// A write to `current_rev`: a value, or the larger of the stored one and a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevWrite {
    Set(i64),
    /// `max(document.current_rev, n)`, never backwards.
    MaxWith(i64),
}

/// The document columns a write may set. `None` leaves the column alone; for a
/// nullable column `Some(None)` writes NULL. `id`, `change_seq`, `content` and
/// `content_key` are not settable here: content goes in via `content`.
#[derive(Debug, Clone, Default)]
pub struct DocumentWriteValues {
    pub slug: Option<String>,
    pub document_type: Option<Option<String>>,
    pub archived: Option<bool>,
    pub readonly: Option<bool>,
    pub parent_id: Option<Option<String>>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub current_rev: Option<RevWrite>,
    pub published_rev: Option<Option<i64>>,
    /// From `store_document_content`, before the transaction, since spilling it is external I/O.
    pub content: Option<StoredDocumentContent>,
}

impl DocumentWriteValues {
    /// Whether a write to these columns changes what the tree walk sees.
    fn changes_tree(&self) -> bool {
        self.parent_id.is_some() || self.document_type.is_some() || self.archived.is_some()
    }

    /// `col = ?` assignments for every column set (without `change_seq`).
    fn assignments(&self) -> (Vec<String>, Params) {
        let mut sets: Vec<String> = Vec::new();
        let mut values: Params = Vec::new();
        if let Some(slug) = &self.slug {
            sets.push("slug = ?".to_owned());
            values.push(slug.clone().into_value());
        }
        if let Some(document_type) = &self.document_type {
            sets.push("type = ?".to_owned());
            values.push(document_type.clone().into_value());
        }
        if let Some(archived) = self.archived {
            sets.push("archived = ?".to_owned());
            values.push(archived.into_value());
        }
        if let Some(readonly) = self.readonly {
            sets.push("readonly = ?".to_owned());
            values.push(readonly.into_value());
        }
        if let Some(parent_id) = &self.parent_id {
            sets.push("parent_id = ?".to_owned());
            values.push(parent_id.clone().into_value());
        }
        if let Some(created_at) = self.created_at {
            sets.push("created_at = ?".to_owned());
            values.push(created_at.into_value());
        }
        if let Some(updated_at) = self.updated_at {
            sets.push("updated_at = ?".to_owned());
            values.push(updated_at.into_value());
        }
        match self.current_rev {
            Some(RevWrite::Set(rev)) => {
                sets.push("current_rev = ?".to_owned());
                values.push(rev.into_value());
            }
            Some(RevWrite::MaxWith(rev)) => {
                sets.push("current_rev = max(document.current_rev, ?)".to_owned());
                values.push(rev.into_value());
            }
            None => {}
        }
        if let Some(published_rev) = self.published_rev {
            sets.push("published_rev = ?".to_owned());
            values.push(published_rev.into_value());
        }
        if let Some(content) = &self.content {
            let columns = content_columns(content);
            sets.push("content = ?".to_owned());
            values.push(columns.content.into_value());
            sets.push("content_key = ?".to_owned());
            values.push(columns.content_key.into_value());
        }
        (sets, values)
    }
}

fn counters(s: &SpaceStore) -> &ChangeCounters {
    s.state().counters()
}

/// Bumped whenever a document row changes in a way the tree walk reads: created,
/// deleted, moved, archived or restored, or retyped. A cached tree is valid while
/// this is unchanged. In-process, like the app's other read caches; it also moves
/// when the space's caches are invalidated.
pub(crate) fn document_tree_version(s: &SpaceStore) -> u64 {
    counters(s).tree.load(Ordering::SeqCst) + s.state().generation()
}

pub(crate) fn document_tree_changed(s: &SpaceStore) {
    counters(s).tree.fetch_add(1, Ordering::SeqCst);
}

/// Bumped whenever a stored property row is written, so a cached key list is
/// rebuilt instead of waiting out its TTL. Also moves on cache invalidation.
pub(crate) fn property_key_version(s: &SpaceStore) -> u64 {
    counters(s).properties.load(Ordering::SeqCst) + s.state().generation()
}

pub(crate) fn property_keys_changed(s: &SpaceStore) {
    counters(s).properties.fetch_add(1, Ordering::SeqCst);
}

/// Take the next value from the space's counter, in the caller's transaction.
///
/// Being a write, it takes SQLite's write lock and holds it to the commit, so
/// callers allocate first and no other transaction interleaves an allocation.
pub async fn next_change_seq(s: &SpaceStore) -> Result<i64> {
    // One metadata row per space database, so no key.
    let rows: Vec<i64> = s
        .db
        .query_all(
            "UPDATE space_metadata SET change_seq = change_seq + 1 RETURNING change_seq",
            params![],
            |r| r.i64(0),
        )
        .await?;
    rows.first().copied().ok_or_else(|| {
        Error::Other("Space metadata is missing; cannot allocate a change sequence".to_owned())
    })
}

/// `WHERE` for one document, optionally only while it sits at one of `expected`
/// (an empty list is a condition nothing satisfies) and meets `guard`.
fn document_condition(
    id: &str,
    expected: Option<&[i64]>,
    guard: Option<&(String, Params)>,
) -> (String, Params) {
    if let Some(list) = expected {
        if list.is_empty() {
            return ("1 = 0".to_owned(), params![]);
        }
    }
    let mut parts: Vec<String> = vec!["document.id = ?".to_owned()];
    let mut values: Params = params![id];
    if let Some(list) = expected {
        parts.push(format!("document.change_seq IN ({})", placeholders(list.len())));
        for seq in list {
            values.push((*seq).into_value());
        }
    }
    if let Some((sql, guard_params)) = guard {
        parts.push(format!("({sql})"));
        values.extend(guard_params.iter().cloned());
    }
    (parts.join(" AND "), values)
}

/// Write a document and move its sequence, optionally only while it still sits at
/// one of `expected`, and while `guard` (a SQL condition with its parameters over
/// `document`) holds. Zero rows updated is the conflict.
pub async fn touch_document(
    s: &SpaceStore,
    id: &str,
    values: DocumentWriteValues,
    expected: Option<&[i64]>,
    guard: Option<(String, Params)>,
) -> Result<DocumentWriteResult> {
    if let Some(content) = &values.content {
        if content.document_id != id {
            return Err(Error::invalid(format!(
                "Content stored for {} cannot be written to {id}",
                content.document_id
            )));
        }
    }
    let id = id.to_owned();
    let expected: Option<Vec<i64>> = expected.map(|list| list.to_vec());
    s.tx(move |tx| async move {
        let change_seq = next_change_seq(&tx).await?;
        let replaced_key: Option<String> = if values.content.is_some() {
            tx.db
                .query_opt(
                    "SELECT content_key FROM document WHERE id = ?",
                    params![&id],
                    |r| r.opt_string(0),
                )
                .await?
                .flatten()
        } else {
            None
        };

        let (mut sets, mut set_params) = values.assignments();
        sets.push("change_seq = ?".to_owned());
        set_params.push(change_seq.into_value());
        let (condition, condition_params) =
            document_condition(&id, expected.as_deref(), guard.as_ref());
        set_params.extend(condition_params);
        let sql = format!(
            "UPDATE document SET {} WHERE {condition} RETURNING id",
            sets.join(", ")
        );
        let rows: Vec<String> = tx.db.query_all(&sql, set_params, |r| r.string(0)).await?;
        let written = !rows.is_empty();
        if written && values.changes_tree() {
            document_tree_changed(&tx);
        }
        // A write that throws leaves its blob under the document's prefix, removed with the document.
        let unreferenced: Option<String> = if written {
            replaced_key
        } else {
            values.content.as_ref().and_then(|content| content.content_key.clone())
        };
        if let Some(key) = unreferenced {
            tx.after_commit(move |store| {
                let store = store.clone();
                tokio::spawn(async move {
                    // The TS warns and carries on: an orphaned blob only costs storage.
                    if let Err(error) = delete_spilled_content(&store, &key).await {
                        eprintln!(
                            "warn: failed to delete spilled document content {key} in space {}: {error}",
                            store.space_id
                        );
                    }
                });
            });
        }
        Ok(if written {
            DocumentWriteResult::Written { change_seq }
        } else {
            DocumentWriteResult::NotWritten
        })
    })
    .await
}

/// Write several documents at one sequence. They changed together, so they share
/// the value, in one statement rather than one per document. `values.content` is ignored.
pub async fn touch_documents(
    s: &SpaceStore,
    ids: &[String],
    values: DocumentWriteValues,
) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = ids.to_vec();
    let changes_tree = values.changes_tree();
    let mut values = values;
    values.content = None;
    s.tx(move |tx| async move {
        let change_seq = next_change_seq(&tx).await?;
        let (mut sets, mut set_params) = values.assignments();
        sets.push("change_seq = ?".to_owned());
        set_params.push(change_seq.into_value());
        for id in &ids {
            set_params.push(id.into_value());
        }
        let sql = format!(
            "UPDATE document SET {} WHERE document.id IN ({})",
            sets.join(", "),
            placeholders(ids.len())
        );
        tx.db.execute(&sql, set_params).await?;
        Ok(())
    })
    .await?;
    if changes_tree {
        document_tree_changed(s);
    }
    Ok(())
}

/// Delete a document, optionally only while it still sits at one of `expected`.
pub async fn delete_document_row(
    s: &SpaceStore,
    id: &str,
    expected: Option<&[i64]>,
) -> Result<bool> {
    let (condition, condition_params) = document_condition(id, expected, None);
    let sql = format!("DELETE FROM document WHERE {condition} RETURNING id");
    let rows: Vec<String> = s.db.query_all(&sql, condition_params, |r| r.string(0)).await?;
    if !rows.is_empty() {
        document_tree_changed(s);
    }
    Ok(!rows.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assignments_follow_the_set_columns() {
        let values = DocumentWriteValues {
            archived: Some(true),
            updated_at: Some(5),
            current_rev: Some(RevWrite::MaxWith(3)),
            ..Default::default()
        };
        let (sets, params) = values.assignments();
        assert_eq!(
            sets,
            vec![
                "archived = ?".to_owned(),
                "updated_at = ?".to_owned(),
                "current_rev = max(document.current_rev, ?)".to_owned(),
            ]
        );
        assert_eq!(params.len(), 3);
        assert!(values.changes_tree());
        assert!(!DocumentWriteValues::default().changes_tree());
    }

    #[test]
    fn condition_with_empty_expected_matches_nothing() {
        let (sql, params) = document_condition("d", Some(&[]), None);
        assert_eq!(sql, "1 = 0");
        assert!(params.is_empty());
        let (sql, params) = document_condition("d", Some(&[1, 2]), None);
        assert_eq!(sql, "document.id = ? AND document.change_seq IN (?, ?)");
        assert_eq!(params.len(), 3);
    }

    #[tokio::test]
    async fn versions_count_up_per_space_and_move_on_invalidation() {
        use crate::documents::store::test_support::temp_space_store;
        let (_dir, s) = temp_space_store().await;
        let (_other_dir, other) = temp_space_store().await;
        document_tree_changed(&s);
        assert_eq!(document_tree_version(&s), 1);
        assert_eq!(document_tree_version(&other), 0);
        assert_eq!(property_key_version(&s), 0);

        s.state().invalidate_caches();
        assert_eq!(document_tree_version(&s), 2);
        assert_eq!(property_key_version(&s), 1);
    }
}
