use serde_json::Value;

use vektor_core::documents::categories::CategoryInput;
use vektor_core::documents::category_sort::CategoryDocumentSort;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn input(args: &Args) -> CategoryInput {
    CategoryInput {
        name: args.opt_string("name").unwrap_or_default(),
        slug: args.opt_string("slug").unwrap_or_default(),
        description: args.opt_string("description"),
        color: args.opt_string("color"),
        icon: args.opt_string("icon"),
        document_sort: args
            .opt_string("documentSort")
            .and_then(|value| CategoryDocumentSort::parse(&value)),
        document_limit: args.opt_i64("documentLimit"),
    }
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let categories = || space.categories();
    let value = match method {
        "categories.list" => to_value(categories().list().await?)?,
        "categories.get" => match categories().get(args.str("id")?).await? {
            Some(category) => to_value(category)?,
            None => Value::Null,
        },
        "categories.create" => to_value(categories().create(input(args)).await?)?,
        "categories.update" => match categories().update(args.str("id")?, input(args)).await? {
            Some(category) => to_value(category)?,
            None => Value::Null,
        },
        "categories.reorder" => serde_json::json!(
            space.categories().reorder(&args.strings("categoryIds")?,
            )
            .await?
        ),
        "categories.delete" => serde_json::json!(categories().delete(args.str("id")?).await?),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
