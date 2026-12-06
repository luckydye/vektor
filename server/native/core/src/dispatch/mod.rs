use serde_json::{Map, Value};

use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

mod access;
mod acl;
mod ai;
mod audit;
mod canvas;
mod categories;
mod chat;
mod comments;
mod documents;
mod email;
mod extensions;
mod files;
mod oauth;
mod preferences;
mod revisions;
mod runners;
mod runs;
mod schedules;
mod search;
mod secrets;
mod series;
mod spaces;

pub struct Args(Map<String, Value>);

impl Args {
    pub fn new(value: Value) -> std::result::Result<Self, napi::Error> {
        match value {
            Value::Object(map) => Ok(Self(map)),
            Value::Null => Ok(Self(Map::new())),
            _ => Err(napi::Error::from_reason("arguments must be a JSON object")),
        }
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key).filter(|value| !value.is_null())
    }

    /// The value even when it is an explicit `null`, for fields where null clears a column.
    pub fn raw(&self, key: &str) -> Option<&Value> {
        self.0.get(key)
    }

    pub fn str(&self, key: &str) -> Result<&str> {
        self.get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| Error::invalid(format!("missing argument: {key}")))
    }

    pub fn opt_str(&self, key: &str) -> Option<&str> {
        self.get(key).and_then(Value::as_str)
    }

    pub fn string(&self, key: &str) -> Result<String> {
        Ok(self.str(key)?.to_owned())
    }

    pub fn opt_string(&self, key: &str) -> Option<String> {
        self.opt_str(key).map(str::to_owned)
    }

    pub fn i64(&self, key: &str) -> Result<i64> {
        self.get(key)
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::invalid(format!("missing argument: {key}")))
    }

    pub fn opt_i64(&self, key: &str) -> Option<i64> {
        self.get(key).and_then(Value::as_i64)
    }

    pub fn opt_usize(&self, key: &str) -> Option<usize> {
        self.get(key)
            .and_then(Value::as_u64)
            .map(|value| value as usize)
    }

    pub fn bool(&self, key: &str) -> bool {
        self.get(key).and_then(Value::as_bool).unwrap_or(false)
    }

    pub fn opt_bool(&self, key: &str) -> Option<bool> {
        self.get(key).and_then(Value::as_bool)
    }

    pub fn strings(&self, key: &str) -> Result<Vec<String>> {
        let value = self
            .get(key)
            .ok_or_else(|| Error::invalid(format!("missing argument: {key}")))?;
        serde_json::from_value(value.clone())
            .map_err(|error| Error::invalid(format!("{key}: {error}")))
    }

    pub fn opt_strings(&self, key: &str) -> Option<Vec<String>> {
        serde_json::from_value(self.get(key)?.clone()).ok()
    }

    pub fn object(&self, key: &str) -> Result<Map<String, Value>> {
        match self.get(key) {
            Some(Value::Object(map)) => Ok(map.clone()),
            _ => Ok(Map::new()),
        }
    }

    pub fn json<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<T> {
        serde_json::from_value(
            self.get(key)
                .cloned()
                .ok_or_else(|| Error::invalid(format!("missing argument: {key}")))?,
        )
        .map_err(|error| Error::invalid(format!("{key}: {error}")))
    }

    pub fn opt_json<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        match self.get(key) {
            Some(value) => serde_json::from_value(value.clone())
                .map(Some)
                .map_err(|error| Error::invalid(format!("{key}: {error}"))),
            None => Ok(None),
        }
    }
}

pub fn to_value<T: serde::Serialize>(value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(Error::from)
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Value> {
    if let Some(value) = documents::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = email::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = oauth::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = revisions::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = comments::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = categories::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = canvas::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = files::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = secrets::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = extensions::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = audit::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = ai::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = preferences::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = chat::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = access::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = acl::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = schedules::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = runners::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = series::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = runs::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = search::dispatch(space, method, args).await? {
        return Ok(value);
    }
    if let Some(value) = spaces::dispatch(space, method, args).await? {
        return Ok(value);
    }
    Err(Error::invalid(format!("unknown method: {method}")))
}
