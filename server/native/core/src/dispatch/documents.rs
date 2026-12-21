use std::collections::HashSet;

use serde_json::{json, Map, Value};

use vektor_core::documents::property_store::{
    ListPropertyValuesOptions, PatchDocumentPropertiesResult,
};
use vektor_core::documents::store::{
    CreateDocumentOptions, CreateDocumentOutcome, DocumentChildrenOptions, DocumentParentChange,
    DocumentSort, ListDocumentsOptions,
};
use vektor_core::documents::stored_content::StoredDocumentContent;
use vektor_core::space::change_seq::{
    DocumentWriteOutcome, DocumentWriteResult, DocumentWriteValues, RevWrite,
};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn readable(args: &Args) -> Result<Option<HashSet<String>>> {
    args.opt_json("readable")
}

fn list_options(args: &Args) -> Result<ListDocumentsOptions> {
    Ok(ListDocumentsOptions {
        limit: args.opt_usize("limit"),
        document_type: args.opt_string("documentType"),
        exclude_type: args.opt_string("excludeType"),
        readable: readable(args)?,
        count_total: args.bool("countTotal"),
        cursor: args.opt_string("cursor"),
        include_files: args.bool("includeFiles"),
    })
}

fn children_options(args: &Args) -> DocumentChildrenOptions {
    DocumentChildrenOptions {
        limit: args.opt_usize("limit"),
        cursor: args.opt_string("cursor"),
        sort: args.opt_string("sort").map(|key| DocumentSort {
            key,
            descending: args.opt_bool("descending").unwrap_or(false),
        }),
    }
}

fn create_options(args: &Args) -> CreateDocumentOptions {
    CreateDocumentOptions {
        properties: args
            .get("properties")
            .map(|_| args.object("properties").unwrap_or_default()),
        parent_id: args.opt_string("parentId"),
        document_type: args.opt_string("type"),
        readonly: args.bool("readonly"),
        created_at: args.opt_i64("createdAt"),
        updated_at: args.opt_i64("updatedAt"),
    }
}

fn write_values(args: &Args) -> Result<DocumentWriteValues> {
    let content = match args.get("content") {
        Some(value) => Some(StoredDocumentContent {
            document_id: value
                .get("documentId")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::invalid("missing content.documentId"))?
                .to_owned(),
            content: value
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            content_key: value
                .get("contentKey")
                .and_then(Value::as_str)
                .map(str::to_owned),
        }),
        None => None,
    };
    Ok(DocumentWriteValues {
        slug: args.opt_string("slug"),
        document_type: args
            .raw("type")
            .or_else(|| args.raw("documentType"))
            .map(|value| value.as_str().map(str::to_owned)),
        archived: args.opt_bool("archived"),
        readonly: args.opt_bool("readonly"),
        parent_id: args
            .raw("parentId")
            .map(|value| value.as_str().map(str::to_owned)),
        created_at: args.opt_i64("createdAt"),
        updated_at: args.opt_i64("updatedAt"),
        current_rev: args.opt_i64("currentRev").map(RevWrite::Set),
        published_rev: args.raw("publishedRev").map(|value| value.as_i64()),
        content,
    })
}

fn expected(args: &Args) -> Result<Option<Vec<i64>>> {
    args.opt_json("expected")
}

fn written(result: DocumentWriteResult) -> Value {
    match result {
        DocumentWriteResult::Written { change_seq } => {
            json!({ "ok": true, "changeSeq": change_seq })
        }
        DocumentWriteResult::NotWritten => json!({ "ok": false }),
    }
}

fn updated<T: serde::Serialize>(outcome: DocumentWriteOutcome<T>) -> Result<Value> {
    match outcome {
        DocumentWriteOutcome::Ok(document) => {
            Ok(json!({ "ok": true, "document": to_value(document)? }))
        }
        DocumentWriteOutcome::Missing => Ok(json!({ "ok": false, "reason": "missing" })),
        DocumentWriteOutcome::Conflict => Ok(json!({ "ok": false, "reason": "conflict" })),
    }
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let documents = || space.documents();
    let value = match method {
        "documents.get" => match documents().get(args.str("id")?).await? {
            Some(document) => to_value(document)?,
            None => Value::Null,
        },
        "documents.getBySlug" => match documents().get_by_slug(args.str("slug")?).await? {
            Some(document) => to_value(document)?,
            None => Value::Null,
        },
        "documents.content" => match documents().content(args.str("id")?).await? {
            Some(content) => Value::String(content),
            None => Value::Null,
        },
        "documents.list" => to_value(documents().list(list_options(args)?).await?)?,
        "documents.children" => {
            let parent = args.str("parentId")?;
            let readable = readable(args)?;
            to_value(
                documents()
                    .children(parent, readable.as_ref(), children_options(args))
                    .await?,
            )?
        }
        "documents.breadcrumbs" => to_value(documents().breadcrumbs(args.str("id")?).await?)?,
        "documents.create" => {
            let options = create_options(args);
            to_value(documents().create(args.str("slug")?, args.str("content")?, options).await?)?
        }
        "documents.createUnique" => {
            let options = create_options(args);
            let outcome = documents()
                .create_unique(args.str("slug")?, args.str("content")?, args.str("uniqueKey")?, options)
                .await?;
            match outcome {
                CreateDocumentOutcome::Created(document) => {
                    json!({ "ok": true, "document": to_value(document)? })
                }
                CreateDocumentOutcome::Taken(holder) => {
                    json!({ "ok": false, "holder": to_value(holder)? })
                }
            }
        }
        "documents.update" => {
            let document_type = match args.get("documentType") {
                Some(Value::String(value)) => Some(Some(value.clone())),
                Some(Value::Null) => Some(None),
                _ => None,
            };
            let outcome = documents()
                .update(
                    args.str("id")?,
                    args.str("content")?,
                    document_type,
                    expected(args)?.as_deref(),
                )
                .await?;
            updated(outcome)?
        }
        "documents.setParent" => {
            let result: Option<DocumentParentChange> = documents()
                .set_parent(
                    args.str("id")?,
                    args.opt_str("parentId"),
                    expected(args)?.as_deref(),
                )
                .await?;
            match result {
                Some(change) => to_value(change)?,
                None => Value::Null,
            }
        }
        "documents.patchProperties" => {
            let patch: Map<String, Value> = args.object("patch")?;
            let result: PatchDocumentPropertiesResult = space
                .properties()
                .patch(args.str("id")?, &patch, expected(args)?.as_deref())
                .await?;
            to_value(result)?
        }
        "documents.properties" => {
            to_value(space.properties().list(args.opt_str("parentId")).await?)?
        }
        "properties.triggerKeys" => to_value(
            space.properties().trigger_keys(args.str("documentId")?,
            )
            .await?
            .into_iter()
            .map(|key| vektor_core::documents::properties::canonical_property_key(&key))
            .collect::<Vec<_>>(),
        )?,
        "properties.insertUnique" => {
            json!(
                space.properties().insert_unique(args.str("documentId")?,
                    args.str("key")?,
                    args.str("value")?,
                )
                .await?
            )
        }
        "properties.renameColumn" => {
            let renamed = space.properties().rename_column(args.str("databaseId")?,
                args.str("from")?,
                args.str("to")?,
            )
            .await?;
            to_value(renamed.schema_json)?
        }
        "properties.listValues" => {
            let (values, has_more) = space.properties().values(args.str("key")?,
                &ListPropertyValuesOptions {
                    prefix: args.opt_string("prefix").unwrap_or_default(),
                    limit: args.opt_usize("limit").unwrap_or(50),
                    min_documents: args.opt_i64("minDocuments").unwrap_or(0),
                },
            )
            .await?;
            json!({ "values": values, "hasMore": has_more })
        }
        "documents.setReadonly" => {
            let readonly =
                args.opt_bool("readonly").ok_or_else(|| Error::invalid("missing argument: readonly"))?;
            written(
                documents()
                    .set_readonly(args.str("id")?, readonly, expected(args)?.as_deref())
                    .await?,
            )
        }
        "documents.archive" => written(
            documents()
                .archive(args.str("id")?, expected(args)?.as_deref())
                .await?,
        ),
        "documents.restore" => written(
            documents()
                .restore(args.str("id")?, expected(args)?.as_deref())
                .await?,
        ),
        "documents.delete" => {
            json!(
                documents()
                    .delete(args.str("id")?, expected(args)?.as_deref())
                    .await?
            )
        }
        "documents.storeContent" => {
            let stored = space.documents().store_content(args.str("id")?,
                args.opt_str("type"), args.str("content")?,
            )
            .await?;
            to_value(stored)?
        }
        "documents.findByProperty" => match space.documents().find_by_property(args.str("key")?,
            args.str("value")?,
        )
        .await?
        {
            Some(document) => to_value(document)?,
            None => Value::Null,
        },
        "documents.getByIds" => {
            let ids = args.strings("ids")?;
            let docs = space.documents().by_ids(&ids).await?;
            to_value(docs)?
        }
        "documents.authState" => {
            match space.documents().archived_state(args.str("id")?).await? {
                Some(archived) => Value::Bool(archived),
                None => Value::Null,
            }
        }
        "documents.isReadonly" => {
            json!(space.documents().is_readonly(args.str("id")?).await?)
        }
        "documents.listArchived" => {
            let readable = readable(args)?;
            let (docs, cursor) = space.documents().archived(args.opt_str("parentId"),
                readable.as_ref(),
                args.opt_usize("limit"),
                args.opt_str("cursor"),
            )
            .await?;
            json!({ "documents": to_value(docs)?, "nextCursor": cursor })
        }
        "documents.listPinned" => {
            let readable = readable(args)?;
            to_value(space.documents().pinned(readable.as_ref()).await?)?
        }
        "documents.allByCategories" => {
            let slugs = args.strings("categorySlugs")?;
            let readable = readable(args)?;
            let user_email = args.opt_str("userEmail");
            to_value(
                space.documents().by_categories(&slugs,
                    readable.as_ref(),
                    user_email,
                )
                .await?,
            )?
        }
        "documents.touch" => {
            let guard = args.opt_str("guardType").map(|document_type| {
                (
                    "document.type = ?".to_owned(),
                    vektor_core::params![document_type],
                )
            });
            written(
                space.documents().touch(args.str("id")?,
                    write_values(args)?,
                    expected(args)?.as_deref(),
                    guard,
                )
                .await?,
            )
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
