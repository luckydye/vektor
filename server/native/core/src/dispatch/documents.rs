use std::collections::HashSet;

use serde_json::{json, Map, Value};

use vektor_core::documents::property_store::PatchDocumentPropertiesResult;
use vektor_core::documents::store as documents;
use vektor_core::documents::store::{
    CreateDocumentOptions, DocumentChildrenOptions, DocumentListing, DocumentParentChange,
    DocumentSort, ListDocumentsOptions,
};
use vektor_core::documents::stored_content::StoredDocumentContent;
use vektor_core::space::change_seq::{DocumentWriteOutcome, DocumentWriteResult};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn readable(args: &Args) -> Option<HashSet<String>> {
    args.opt_strings("readable")
        .map(|ids| ids.into_iter().collect())
}

fn list_options(args: &Args) -> ListDocumentsOptions {
    ListDocumentsOptions {
        limit: args.opt_usize("limit"),
        document_type: args.opt_string("documentType"),
        exclude_type: args.opt_string("excludeType"),
        readable: readable(args),
        count_total: args.bool("countTotal"),
        cursor: args.opt_string("cursor"),
        include_files: args.bool("includeFiles"),
    }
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

fn stored_content(args: &Args) -> Result<StoredDocumentContent> {
    let stored = args
        .get("stored")
        .ok_or_else(|| Error::invalid("missing argument: stored"))?;
    Ok(StoredDocumentContent {
        document_id: stored
            .get("documentId")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::invalid("missing stored.documentId"))?
            .to_owned(),
        content: stored
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        content_key: stored
            .get("contentKey")
            .and_then(Value::as_str)
            .map(str::to_owned),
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
        "documents.list" => to_value(documents().list(list_options(args)).await?)?,
        "documents.children" => {
            let parent = args.str("parentId")?;
            let readable = readable(args);
            to_value(
                documents()
                    .children(parent, readable.as_ref(), children_options(args))
                    .await?,
            )?
        }
        "documents.breadcrumbs" => to_value(documents().breadcrumbs(args.str("id")?).await?)?,
        "documents.create" => {
            let stored = stored_content(args)?;
            let options = create_options(args);
            to_value(
                documents()
                    .create(args.str("slug")?, stored, options)
                    .await?,
            )?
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
            let result: PatchDocumentPropertiesResult = documents()
                .patch_properties(args.str("id")?, &patch, expected(args)?.as_deref())
                .await?;
            to_value(result)?
        }
        "documents.properties" => {
            to_value(documents().properties(args.opt_str("parentId")).await?)?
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
            let stored = vektor_core::documents::stored_content::store_document_content(
                space.store(),
                args.str("id")?,
                args.str("content")?,
            )
            .await?;
            to_value(stored)?
        }
        "documents.findByProperty" => match documents::find_document_by_property(
            space.store(),
            args.str("key")?,
            args.str("value")?,
        )
        .await?
        {
            Some(document) => to_value(document)?,
            None => Value::Null,
        },
        "documents.getByIds" => {
            let ids = args.strings("ids")?;
            let docs = documents::get_documents_by_ids(space.store(), &ids).await?;
            to_value(docs)?
        }
        "documents.authState" => {
            match documents::get_document_auth_state(space.store(), args.str("id")?).await? {
                Some(archived) => Value::Bool(archived),
                None => Value::Null,
            }
        }
        "documents.isReadonly" => {
            json!(documents::document_is_readonly_by_id(space.store(), args.str("id")?).await?)
        }
        "documents.listArchived" => {
            let readable = readable(args);
            let (docs, cursor) = documents::list_archived_documents(
                space.store(),
                readable.as_ref(),
                args.opt_usize("limit"),
                args.opt_str("cursor"),
            )
            .await?;
            json!({ "documents": to_value(docs)?, "nextCursor": cursor })
        }
        "documents.listPinned" => {
            let readable = readable(args);
            to_value(documents::list_pinned_documents(space.store(), readable.as_ref()).await?)?
        }
        "documents.allByCategories" => {
            let slugs = args.strings("categorySlugs")?;
            let readable = readable(args);
            let user_email = args.opt_str("userEmail");
            to_value(
                documents::list_all_documents_by_categories(
                    space.store(),
                    &slugs,
                    readable.as_ref(),
                    user_email,
                )
                .await?,
            )?
        }
        "documents.generateUniqueSlug" => {
            json!(
                documents::generate_unique_slug(
                    space.store(),
                    args.str("title")?,
                    args.opt_str("excludeId")
                )
                .await?
            )
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[allow(dead_code)]
fn listing(value: DocumentListing) -> Result<Value> {
    serde_json::to_value(value).map_err(Error::from)
}
