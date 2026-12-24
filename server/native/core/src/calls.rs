//! Everything about a call that does not depend on how JavaScript is reached.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use vektor_core::acl::actor::Actor;
use vektor_core::acl::store::AclGrantee;
use vektor_core::blob::{StoredFileListing, StoredFileStat};
use vektor_core::documents::serialization::CollaborationContentFormat;
use vektor_core::platform::locator::SpaceLocation;
use vektor_core::platform::spaces::NewSpace;
use vektor_core::platform::state::Platform;
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use crate::dispatch::{self, Args};
use crate::reservations::Reservations;

pub fn to_json(value: &impl Serialize) -> Result<String> {
    Ok(serde_json::to_string(value)?)
}

pub fn from_json<T: serde::de::DeserializeOwned>(what: &str, raw: &str) -> Result<T> {
    serde_json::from_str(raw).map_err(|error| Error::other(format!("invalid {what}: {error}")))
}

pub fn list_from<T: serde::de::DeserializeOwned>(what: &str, raw: Option<&str>) -> Result<Vec<T>> {
    raw.map_or_else(|| Ok(Vec::new()), |raw| from_json(what, raw))
}

pub fn actor_from(raw: Option<&str>) -> Result<Actor> {
    match raw.filter(|raw| !raw.trim().is_empty()) {
        Some(raw) => from_json("actor", raw),
        None => Ok(Actor::system()),
    }
}

fn args_from(raw: Option<&str>) -> Result<Args> {
    match raw.filter(|raw| !raw.trim().is_empty()) {
        Some(raw) => Args::new(from_json("arguments", raw)?),
        None => Args::new(Value::Null),
    }
}

pub fn content_format(format: &str) -> Result<CollaborationContentFormat> {
    match format {
        "html" => Ok(CollaborationContentFormat::Html),
        "source-code" => Ok(CollaborationContentFormat::SourceCode),
        other => Err(Error::invalid(format!("unknown collaboration content format \"{other}\""))),
    }
}

/// Runs one method and returns its result as JSON.
pub async fn invoke(
    space: &SpaceHandle,
    reservations: &Reservations,
    method: &str,
    args: Option<&str>,
) -> Result<String> {
    let args = args_from(args)?;
    let value = match method {
        "ai.reserveTokens" => {
            let reservation = space.ai().reserve_tokens(args.i64("inputTokens")?).await?;
            json!({ "id": reservations.insert(space.id(), reservation) })
        }
        "ai.settleTokens" => {
            let reservation = reservations
                .take(space.id(), args.i64("id")? as u64)
                .ok_or_else(|| Error::other("unknown AI token reservation"))?;
            space.ai().settle_tokens(reservation, args.opt_i64("actualTokens")).await?;
            Value::Null
        }
        _ => dispatch::dispatch(space, method, &args).await?,
    };
    to_json(&value)
}

/// Runs one method inside an open transaction.
pub async fn invoke_in_tx(space: &SpaceHandle, method: &str, args: Option<&str>) -> Result<String> {
    to_json(&dispatch::dispatch(space, method, &args_from(args)?).await?)
}

pub async fn read_space(space: &SpaceHandle) -> Result<Option<String>> {
    space.read().await?.map(|space| to_json(&space)).transpose()
}

pub async fn update_space(
    space: &SpaceHandle,
    name: &str,
    slug: &str,
    preferences: Option<&str>,
) -> Result<Option<String>> {
    let preferences: Vec<(String, String)> = list_from("preferences", preferences)?;
    space.update(name, slug, Some(&preferences)).await?.map(|space| to_json(&space)).transpose()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialGrant {
    user_id: Option<String>,
    group_id: Option<String>,
    target_name: Option<String>,
    permission: String,
}

#[derive(Clone, Copy)]
pub struct SpaceCreation<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub slug: &'a str,
    pub actor: &'a str,
    pub grants: Option<&'a str>,
    pub preferences: Option<&'a str>,
}

pub async fn create_space(
    platform: &Platform,
    location: &SpaceLocation,
    new: SpaceCreation<'_>,
) -> Result<String> {
    let preferences: Vec<(String, String)> = list_from("preferences", new.preferences)?;
    let grants: Vec<(AclGrantee, String)> = list_from("grants", new.grants)?
        .into_iter()
        .map(|InitialGrant { user_id, group_id, target_name, permission }| {
            (AclGrantee { user_id, group_id, target_name }, permission)
        })
        .collect();
    let grants: Vec<(AclGrantee, &str)> =
        grants.iter().map(|(grantee, permission)| (grantee.clone(), permission.as_str())).collect();
    let space = platform
        .create_space(
            actor_from(Some(new.actor))?,
            location,
            NewSpace {
                id: new.id,
                name: new.name,
                slug: new.slug,
                grants: &grants,
                preferences: &preferences,
            },
        )
        .await?;
    to_json(&space)
}

fn unix_ms(time: std::time::SystemTime) -> i64 {
    time.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn stat_json(stat: StoredFileStat) -> Result<String> {
    to_json(&json!({
        "size": stat.size,
        "updatedAt": unix_ms(stat.updated_at),
        "etag": stat.etag,
    }))
}

pub fn listing_json(listing: StoredFileListing) -> Result<String> {
    let files: Vec<Value> = listing
        .files
        .into_iter()
        .map(|file| json!({ "key": file.key, "size": file.size, "updatedAt": unix_ms(file.updated_at) }))
        .collect();
    to_json(&json!({ "files": files, "cursor": listing.cursor }))
}
