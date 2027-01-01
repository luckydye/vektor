//! Everything about a call that does not depend on how JavaScript is reached.
use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};

use vektor_core::acl::actor::Actor;
use vektor_core::blob::{StoredFileListing, StoredFileStat};
use vektor_core::documents::serialization::CollaborationContentFormat;
use vektor_core::platform::locator::SpaceLocation;
use vektor_core::platform::spaces::NewSpace;
use vektor_core::platform::state::Platform;
use vektor_core::quota::{QuotaKey, QuotaLimits};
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

fn limits_from(raw: Option<&str>) -> Result<Option<QuotaLimits>> {
    match raw.filter(|raw| !raw.trim().is_empty()) {
        Some(raw) => Ok(Some(QuotaLimits::from_json(raw)?)),
        None => Ok(None),
    }
}

pub fn with_limits(space: &SpaceHandle, raw: Option<&str>) -> Result<SpaceHandle> {
    match limits_from(raw)? {
        Some(limits) => Ok(space.with_limits(Arc::new(limits))),
        None => Ok(space.clone()),
    }
}

fn args_from(raw: Option<&str>) -> Result<(Args, Option<QuotaLimits>)> {
    let value = match raw.filter(|raw| !raw.trim().is_empty()) {
        Some(raw) => from_json("arguments", raw)?,
        None => Value::Null,
    };
    let (value, limits) = match value {
        Value::Object(mut map) => {
            let quota = map.remove("$quota");
            let limits = match quota.filter(|value| !value.is_null()) {
                Some(value) => Some(QuotaLimits::from_json(&value.to_string())?),
                None => None,
            };
            (Value::Object(map), limits)
        }
        other => (other, None),
    };
    Ok((Args::new(value)?, limits))
}

pub fn content_format(format: &str) -> Result<CollaborationContentFormat> {
    match format {
        "html" => Ok(CollaborationContentFormat::Html),
        "source-code" => Ok(CollaborationContentFormat::SourceCode),
        other => Err(Error::invalid(format!("unknown collaboration content format \"{other}\""))),
    }
}

async fn call(
    space: &SpaceHandle,
    reservations: &Reservations,
    method: &str,
    args: &Args,
) -> Result<Value> {
    match method {
        "quota.reserve" => {
            let key = QuotaKey::parse(args.str("key")?)?;
            let reservation = space.quota().reserve(key, args.i64("amount")?).await?;
            Ok(json!({ "id": reservations.insert(space.id(), reservation) }))
        }
        "quota.settle" => {
            let reservation = reservations
                .take(space.id(), args.i64("id")? as u64)
                .ok_or_else(|| Error::other("unknown quota reservation"))?;
            space.quota().settle(&reservation, args.opt_i64("actual")).await?;
            Ok(Value::Null)
        }
        _ => dispatch::dispatch(space, method, args).await,
    }
}

/// Runs one method and returns its result as JSON.
pub async fn invoke(
    space: &SpaceHandle,
    reservations: &Reservations,
    method: &str,
    args: Option<&str>,
) -> Result<String> {
    let (args, limits) = args_from(args)?;
    let handle = match limits {
        Some(limits) => space.with_limits(Arc::new(limits)),
        None => space.clone(),
    };
    let value = call(&handle, reservations, method, &args).await?;
    to_json(&value)
}

/// Runs one method inside an open transaction.
pub async fn invoke_in_tx(
    space: &SpaceHandle,
    reservations: &Reservations,
    method: &str,
    args: Option<&str>,
) -> Result<String> {
    let (args, limits) = args_from(args)?;
    let handle = match limits {
        Some(limits) => space.with_limits(Arc::new(limits)),
        None => space.clone(),
    };
    let value = call(&handle, reservations, method, &args).await?;
    to_json(&value)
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

#[derive(Clone, Copy)]
pub struct SpaceCreation<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub slug: &'a str,
    pub actor: &'a str,
    pub preferences: Option<&'a str>,
    pub limits: Option<&'a str>,
}

pub async fn create_space(
    platform: &Platform,
    location: &SpaceLocation,
    new: SpaceCreation<'_>,
) -> Result<String> {
    let preferences: Vec<(String, String)> = list_from("preferences", new.preferences)?;
    let limits = limits_from(new.limits)?.map(Arc::new);
    let space = platform
        .create_space(
            actor_from(Some(new.actor))?,
            location,
            NewSpace {
                id: new.id,
                name: new.name,
                slug: new.slug,
                preferences: &preferences,
                limits,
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
