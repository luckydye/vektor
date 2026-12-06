//! Document categories. Port of `server/src/db/space/categories.ts`.

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::db::{create_id, CategoryAction, IdType, Row, SpaceChange, SpaceStore};
use crate::documents::category_sort::CategoryDocumentSort;
use crate::{params, Error, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: String,
    pub name: String,
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Unset is alphanumeric.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_sort: Option<CategoryDocumentSort>,
    /// How many root documents the sidebar shows before "Show more"; unset shows all.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_limit: Option<i64>,
    pub order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct CategoryInput {
    pub name: String,
    pub slug: String,
    pub description: Option<String>,
    pub color: Option<String>,
    pub icon: Option<String>,
    pub document_sort: Option<CategoryDocumentSort>,
    pub document_limit: Option<i64>,
}

/// `CategorySlugTakenError` is `Error::Conflict` with this message.
fn slug_taken(slug: &str) -> Error {
    Error::Conflict(format!("Category with slug \"{slug}\" already exists"))
}

fn non_empty(value: &Option<String>) -> Option<String> {
    value.clone().filter(|v| !v.is_empty())
}

impl Category {
    pub const COLUMNS: &'static str = "id, name, slug, description, color, icon, document_sort, \
         document_limit, \"order\", created_at, updated_at";

    pub fn from_row(r: &Row) -> Result<Category> {
        let sort = r.opt_string(6)?;
        Ok(Category {
            id: r.string(0)?,
            name: r.string(1)?,
            slug: r.string(2)?,
            description: r.opt_string(3)?.filter(|v| !v.is_empty()),
            color: r.opt_string(4)?.filter(|v| !v.is_empty()),
            icon: r.opt_string(5)?.filter(|v| !v.is_empty()),
            document_sort: sort.as_deref().and_then(CategoryDocumentSort::parse),
            document_limit: r.opt_i64(7)?.filter(|limit| *limit != 0),
            order: r.i64(8)?,
            created_at: r.ts(9)?,
            updated_at: r.ts(10)?,
        })
    }
}

fn data(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

pub(crate) async fn create_category(s: &SpaceStore, input: CategoryInput) -> Result<Category> {
    s.tx(move |tx| async move {
        let slugs: Vec<String> =
            tx.db.query_all("SELECT slug FROM category", params![], |r| r.string(0)).await?;
        if slugs.iter().any(|slug| *slug == input.slug) {
            return Err(slug_taken(&input.slug));
        }

        let id = create_id(IdType::Category);
        let now = s.now_secs();
        let order = slugs.len() as i64;

        tx.db
            .execute(
                "INSERT INTO category (id, name, slug, description, color, icon, document_sort, \
                 document_limit, \"order\", created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    &id,
                    &input.name,
                    &input.slug,
                    non_empty(&input.description),
                    non_empty(&input.color),
                    non_empty(&input.icon),
                    input.document_sort.map(|sort| sort.as_str()),
                    input.document_limit.filter(|limit| *limit != 0),
                    order,
                    now,
                    now
                ],
            )
            .await?;

        tx.emit([SpaceChange::Category {
            action: CategoryAction::Created,
            data: data(json!({
                "categoryId": id,
                "name": input.name,
                "slug": input.slug,
                "order": order,
            })),
        }]);

        Ok(Category {
            id,
            name: input.name,
            slug: input.slug,
            description: input.description,
            color: input.color,
            icon: input.icon,
            document_sort: input.document_sort,
            document_limit: input.document_limit,
            order,
            created_at: now,
            updated_at: now,
        })
    })
    .await
}

pub(crate) async fn get_category(s: &SpaceStore, id: &str) -> Result<Option<Category>> {
    let sql = format!("SELECT {} FROM category WHERE id = ?", Category::COLUMNS);
    s.db.query_opt(&sql, params![id], Category::from_row).await
}

pub async fn get_category_by_slug(s: &SpaceStore, slug: &str) -> Result<Option<Category>> {
    let sql = format!("SELECT {} FROM category WHERE slug = ?", Category::COLUMNS);
    s.db.query_opt(&sql, params![slug], Category::from_row).await
}

/// Every category, by `order`.
pub(crate) async fn list_categories(s: &SpaceStore) -> Result<Vec<Category>> {
    let sql = format!("SELECT {} FROM category", Category::COLUMNS);
    let mut categories = s.db.query_all(&sql, params![], Category::from_row).await?;
    categories.sort_by_key(|category| category.order);
    Ok(categories)
}

pub(crate) async fn update_category(
    s: &SpaceStore,
    id: &str,
    input: CategoryInput,
) -> Result<Option<Category>> {
    let id = id.to_owned();
    s.tx(move |tx| async move {
        let Some(existing) = get_category(&tx, &id).await? else {
            return Ok(None);
        };
        if input.slug != existing.slug && get_category_by_slug(&tx, &input.slug).await?.is_some() {
            return Err(slug_taken(&input.slug));
        }

        let now = s.now_secs();
        tx.db
            .execute(
                "UPDATE category SET name = ?, slug = ?, description = ?, color = ?, icon = ?, \
                 document_sort = ?, document_limit = ?, updated_at = ? WHERE id = ?",
                params![
                    &input.name,
                    &input.slug,
                    non_empty(&input.description),
                    non_empty(&input.color),
                    non_empty(&input.icon),
                    input.document_sort.map(|sort| sort.as_str()),
                    input.document_limit.filter(|limit| *limit != 0),
                    now,
                    &id
                ],
            )
            .await?;

        tx.emit([SpaceChange::Category {
            action: CategoryAction::Updated,
            data: data(json!({
                "categoryId": id,
                "previousSlug": existing.slug,
                "slug": input.slug,
                "name": input.name,
                "order": existing.order,
            })),
        }]);

        Ok(Some(Category {
            id,
            name: input.name,
            slug: input.slug,
            description: input.description,
            color: input.color,
            icon: input.icon,
            document_sort: input.document_sort,
            document_limit: input.document_limit,
            order: existing.order,
            created_at: existing.created_at,
            updated_at: now,
        }))
    })
    .await
}

/// Always `true`, like the TS: deleting a missing category is not an error.
pub(crate) async fn delete_category(s: &SpaceStore, id: &str) -> Result<bool> {
    let id = id.to_owned();
    s.tx(move |tx| async move {
        let existing = get_category(&tx, &id).await?;
        tx.db.execute("DELETE FROM category WHERE id = ?", params![&id]).await?;
        tx.emit([SpaceChange::Category {
            action: CategoryAction::Deleted,
            data: data(json!({
                "categoryId": id,
                "slug": existing.map(|category| category.slug),
            })),
        }]);
        Ok(true)
    })
    .await
}

pub async fn reorder_categories(s: &SpaceStore, category_ids: &[String]) -> Result<bool> {
    let category_ids: Vec<String> = category_ids.to_vec();
    s.tx(move |tx| async move {
        let now = s.now_secs();
        for (index, category_id) in category_ids.iter().enumerate() {
            tx.db
                .execute(
                    "UPDATE category SET \"order\" = ?, updated_at = ? WHERE id = ?",
                    params![index as i64, now, category_id],
                )
                .await?;
        }
        tx.emit([SpaceChange::Category {
            action: CategoryAction::Reordered,
            data: data(json!({ "categoryIds": category_ids })),
        }]);
        Ok(true)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn change_data_is_an_object() {
        let map = data(json!({"categoryId": "c", "slug": null}));
        assert_eq!(map.len(), 2);
        assert!(map["slug"].is_null());
        assert!(data(json!([1])).is_empty());
    }

    #[test]
    fn empty_strings_are_unset() {
        assert_eq!(non_empty(&Some(String::new())), None);
        assert_eq!(non_empty(&Some("x".into())).as_deref(), Some("x"));
    }
}
