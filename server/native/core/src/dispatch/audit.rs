use serde_json::Value;

use vektor_core::space::audit_logs::{AuditDetails, AuditEvent, CreateAuditLogParams};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn event(value: &str) -> Result<AuditEvent> {
    Ok(match value {
        "view" => AuditEvent::View,
        "comment" => AuditEvent::Comment,
        "save" => AuditEvent::Save,
        "publish" => AuditEvent::Publish,
        "unpublish" => AuditEvent::Unpublish,
        "restore" => AuditEvent::Restore,
        "archive" => AuditEvent::Archive,
        "delete" => AuditEvent::Delete,
        "acl_grant" => AuditEvent::AclGrant,
        "acl_revoke" => AuditEvent::AclRevoke,
        "create" => AuditEvent::Create,
        "lock" => AuditEvent::Lock,
        "unlock" => AuditEvent::Unlock,
        "property_update" => AuditEvent::PropertyUpdate,
        "property_delete" => AuditEvent::PropertyDelete,
        other => return Err(Error::invalid(format!("unknown audit event: {other}"))),
    })
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let audit = || space.audit();
    let value = match method {
        "audit.create" => {
            let mut params =
                CreateAuditLogParams::new(args.str("docId")?, event(args.str("event")?)?);
            params.space_id = if args.bool("silent") {
                None
            } else {
                Some(space.id().to_owned())
            };
            params.revision_id = args.opt_i64("revisionId");
            let created = match args.opt_str("detailsJson") {
                Some(details) => {
                    vektor_core::space::audit_logs::create_audit_log_raw(
                        space.store(),
                        params,
                        Some(details.to_owned()),
                    )
                    .await?
                }
                None => {
                    params.details = args.opt_json::<AuditDetails>("details")?.filter(|d| {
                        serde_json::to_value(d)
                            .map(|v| v != Value::Object(Default::default()))
                            .unwrap_or(true)
                    });
                    audit().create(params).await?
                }
            };
            to_value(created)?
        }
        "audit.document" => to_value(
            audit()
                .document(
                    args.str("documentId")?,
                    args.opt_usize("limit"),
                    args.opt_str("cursor"),
                )
                .await?,
        )?,
        "audit.list" => to_value(
            audit()
                .list(args.opt_usize("limit"), args.opt_str("cursor"))
                .await?,
        )?,
        "audit.contributorIds" => to_value(
            vektor_core::space::audit_logs::list_document_contributor_ids(
                space.store(),
                args.str("documentId")?,
            )
            .await?,
        )?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
