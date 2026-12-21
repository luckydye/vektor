use std::collections::HashSet;

use serde_json::json;
use vektor_core::documents::categories::{Category, CategoryInput};
use vektor_core::documents::category_sort::CategoryDocumentSort;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::Error;

use crate::{object, TestSpace, MINUTE};

fn input(name: &str, slug: &str) -> CategoryInput {
    CategoryInput { name: name.into(), slug: slug.into(), ..Default::default() }
}

#[tokio::test]
async fn categories_round_trip_with_all_their_settings() {
    let space = TestSpace::new().await;
    let created = space
        .categories()
        .create(CategoryInput {
            description: Some("How we work".into()),
            color: Some("#ff0000".into()),
            icon: Some("book".into()),
            document_sort: Some(CategoryDocumentSort::Updated),
            document_limit: Some(5),
            ..input("Handbook", "handbook")
        })
        .await
        .unwrap();
    let same = |category: Category| {
        assert_eq!(
            serde_json::to_value(category).unwrap(),
            serde_json::to_value(&created).unwrap()
        );
    };
    same(space.categories().get(&created.id).await.unwrap().unwrap());
    same(space.categories().get_by_slug("handbook").await.unwrap().unwrap());

    space.advance(MINUTE);
    let updated =
        space.categories().update(&created.id, input("Guide", "guide")).await.unwrap().unwrap();
    assert_eq!((updated.name.as_str(), updated.color), ("Guide", None));
    assert_eq!(updated.updated_at, created.updated_at + MINUTE);
    assert!(space.categories().get_by_slug("handbook").await.unwrap().is_none());
    assert!(space.categories().update("category_missing", input("X", "x")).await.unwrap().is_none());
}

#[tokio::test]
async fn slugs_are_taken_once() {
    let space = TestSpace::new().await;
    let a = space.categories().create(input("A", "a")).await.unwrap();
    space.categories().create(input("B", "b")).await.unwrap();
    assert!(matches!(space.categories().create(input("Other", "a")).await, Err(Error::Conflict(_))));
    assert!(matches!(space.categories().update(&a.id, input("A", "b")).await, Err(Error::Conflict(_))));
    assert!(space.categories().update(&a.id, input("Renamed", "a")).await.is_ok());
}

#[tokio::test]
async fn categories_keep_the_order_they_are_given() {
    let space = TestSpace::new().await;
    let mut ids = Vec::new();
    for slug in ["a", "b", "c"] {
        ids.push(space.categories().create(input(slug, slug)).await.unwrap().id);
    }
    let slugs = || async {
        let categories = space.categories().list().await.unwrap();
        categories.into_iter().map(|category| category.slug).collect::<Vec<_>>()
    };
    assert_eq!(slugs().await, ["a", "b", "c"]);
    ids.reverse();
    space.categories().reorder(&ids).await.unwrap();
    assert_eq!(slugs().await, ["c", "b", "a"]);
    space.categories().delete(&ids[1]).await.unwrap();
    assert_eq!(slugs().await, ["c", "a"]);
}

#[tokio::test]
async fn a_category_covers_its_documents_and_everything_below_them() {
    let space = TestSpace::new().await;
    let team = space.categories().create(input("Team", "team")).await.unwrap().id;
    let empty = space.categories().create(input("Empty", "empty")).await.unwrap().id;
    let root = space.document_with("root", CreateDocumentOptions {
        properties: Some(object(json!({ "category": "team" }))),
        ..Default::default()
    })
    .await;
    let below = CreateDocumentOptions { parent_id: Some(root.clone()), ..Default::default() };
    let below = space.document_with("below", below).await;
    space.document("elsewhere").await;

    let covered = space.categories().document_ids(&[team.clone()]).await.unwrap();
    assert_eq!(covered, HashSet::from([root.clone(), below.clone()]));
    assert!(space.categories().document_ids(&[empty]).await.unwrap().is_empty());
    assert_eq!(space.categories().ids_for_documents(&[root, below.clone()]).await.unwrap(), [team]);
    assert!(space.categories().ids_for_documents(&[below]).await.unwrap().is_empty());
}
