use serde_json::Value;

use vektor_core::search::documents as search_documents;
use vektor_core::search::documents::{
    parse_filter_date, PropertyFilter, PropertyRangeFilter, PropertyValueFilter,
    SearchDocumentsOptions,
};
use vektor_core::search::indexing;
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn filters(args: &Args) -> Result<Vec<PropertyFilter>> {
    let Some(Value::Array(items)) = args.get("filters") else {
        return Ok(Vec::new());
    };
    items
        .iter()
        .map(|item| {
            let key = item
                .get("key")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::invalid("filter key is required"))?;
            if item.get("from").is_some() || item.get("before").is_some() {
                let bound = |name: &str| -> Result<Option<String>> {
                    match item.get(name) {
                        None | Some(Value::Null) => Ok(None),
                        Some(Value::String(value)) => parse_filter_date(value)
                            .map(|_| Some(value.clone()))
                            .ok_or_else(|| Error::invalid(format!("invalid {name} date"))),
                        _ => Err(Error::invalid(format!("invalid {name} date"))),
                    }
                };
                return Ok(PropertyFilter::Range(PropertyRangeFilter {
                    key: key.to_owned(),
                    from: bound("from")?,
                    before: bound("before")?,
                }));
            }
            Ok(PropertyFilter::Value(PropertyValueFilter {
                key: key.to_owned(),
                value: item.get("value").and_then(Value::as_str).map(str::to_owned),
            }))
        })
        .collect()
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "search.query" => {
            let doc_ids = args.opt_strings("docIds");
            let options = SearchDocumentsOptions {
                limit: args.opt_usize("limit"),
                cursor: args.opt_string("cursor"),
                filters: filters(args)?,
                parent_id: args.opt_string("parentId"),
                strict: args.bool("strict"),
                // `Args::get` treats null as absent, but a null embedding is
                // how a caller asks for a keyword-only search.
                query_embedding: match args.0.get("queryEmbedding") {
                    Some(Value::Array(_)) => Some(args.opt_json("queryEmbedding")?),
                    Some(Value::Null) => Some(None),
                    _ => None,
                },
            };
            to_value(
                space
                    .search()
                    .query(
                        doc_ids.as_deref(),
                        args.opt_str("query").unwrap_or(""),
                        &options,
                    )
                    .await?,
            )?
        }
        "search.rebuild" => {
            space.search().rebuild().await?;
            Value::Null
        }
        "search.readDocumentType" => {
            match search_documents::read_document_type(space.store(), args.str("id")?).await? {
                Some(document_type) => serde_json::json!({ "type": document_type }),
                None => Value::Null,
            }
        }
        "search.readDocumentIndexSource" => match search_documents::read_document_index_source(
            space.store(),
            args.str("id")?,
            args.bool("includeContent"),
        )
        .await?
        {
            Some(source) => to_value(source)?,
            None => Value::Null,
        },
        "search.writeDocumentIndex" => {
            let index = args.json("index")?;
            search_documents::write_document_index(space.store(), args.str("id")?, &index).await?;
            Value::Null
        }
        "search.readIndexableDocumentIds" => {
            to_value(search_documents::read_indexable_document_ids(space.store()).await?)?
        }
        "search.readStaleIndexDocumentIds" => to_value(
            search_documents::read_stale_index_document_ids(
                space.store(),
                args.str("embeddingModel")?,
            )
            .await?,
        )?,
        "search.updateDocumentEmbedding" => {
            indexing::update_document_embedding(space.store(), args.str("id")?).await?;
            Value::Null
        }
        "search.refreshStaleDocumentIndexes" => {
            indexing::refresh_stale_document_indexes(space.store()).await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
