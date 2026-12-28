//! What every script can call, whoever hosts it.

use std::io::{Cursor, Read, Write};
#[cfg(feature = "engine")]
use std::time::Duration;

use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Digest;

use crate::bytes::{self, MAX_PAYLOAD_BYTES};
use crate::{Error, Result};

#[cfg(feature = "engine")]
const MAX_SLEEP: Duration = Duration::from_secs(5 * 60);

type Function = fn(&[Value]) -> Result<Value>;

/// The functions that only compute; `None` when the name is not one of them.
pub fn computing(name: &str) -> Option<Function> {
    Some(match name {
        "hash" => hash,
        "hmac" => hmac,
        "zipRead" => zip_read,
        "zipWrite" => zip_write,
        _ => return None,
    })
}

/// `None` when the name is not one of these functions.
#[cfg(feature = "engine")]
pub async fn call(name: &str, args: &[Value]) -> Option<Result<Value>> {
    if name == "sleep" {
        return Some(sleep(args.first()).await);
    }
    let function = computing(name)?;
    let args = args.to_vec();
    Some(crate::runtime::blocking(name, move || function(&args)).await)
}

#[cfg(feature = "engine")]
async fn sleep(ms: Option<&Value>) -> Result<Value> {
    let ms = ms.and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
    crate::runtime::sleep(Duration::from_secs_f64(ms / 1000.0).min(MAX_SLEEP)).await;
    Ok(Value::Null)
}

/// Runs `$body` with `$digest` bound to the hash type the script named.
macro_rules! with_digest {
    ($name:expr, $digest:ident => $body:expr) => {{
        let name = match $name {
            None | Some(Value::Null) => "sha256".to_string(),
            name => bytes::text(name).to_lowercase().replace('-', ""),
        };
        match name.as_str() {
            "md5" => { type $digest = md5::Md5; $body }
            "sha1" => { type $digest = sha1::Sha1; $body }
            "sha224" => { type $digest = sha2::Sha224; $body }
            "sha256" => { type $digest = sha2::Sha256; $body }
            "sha384" => { type $digest = sha2::Sha384; $body }
            "sha512" => { type $digest = sha2::Sha512; $body }
            _ => return Err(Error::new(format!("\"{name}\" is not a supported hash algorithm"))),
        }
    }};
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hash(args: &[Value]) -> Result<Value> {
    let data = bytes::unwrap(args.get(1))?;
    Ok(json!(with_digest!(args.first(), D => hex(&D::digest(&data)))))
}

fn hmac(args: &[Value]) -> Result<Value> {
    let key = bytes::unwrap(args.get(1))?;
    let data = bytes::unwrap(args.get(2))?;
    let digest = with_digest!(args.first(), D => {
        let mut mac = Hmac::<D>::new_from_slice(&key).map_err(|error| Error::new(error.to_string()))?;
        mac.update(&data);
        mac.finalize().into_bytes().to_vec()
    });
    Ok(if bytes::text(args.get(3)) == "hex" { json!(hex(&digest)) } else { bytes::wrap(&digest) })
}

fn zip_error(error: impl std::fmt::Display) -> Error {
    Error::new(format!("zip: {error}"))
}

fn zip_read(args: &[Value]) -> Result<Value> {
    let data = bytes::unwrap(args.first())?;
    let mut archive = zip::ZipArchive::new(Cursor::new(data)).map_err(zip_error)?;
    let mut entries = Vec::with_capacity(archive.len());
    let mut total = 0;
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).map_err(zip_error)?;
        let mut data = Vec::new();
        // The declared size is the archive's own claim, so count what comes out.
        let room = (MAX_PAYLOAD_BYTES - total) as u64;
        file.by_ref().take(room + 1).read_to_end(&mut data).map_err(zip_error)?;
        if data.len() as u64 > room {
            return Err(Error::new(format!(
                "Zip decompresses to more than the {MAX_PAYLOAD_BYTES} byte archive limit"
            )));
        }
        total += data.len();
        entries.push(json!({ "name": file.name(), "data": bytes::wrap(&data) }));
    }
    Ok(json!({ "entries": entries }))
}

fn zip_write(args: &[Value]) -> Result<Value> {
    let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    for entry in args.first().and_then(Value::as_array).into_iter().flatten() {
        archive.start_file(bytes::text(entry.get("name")), options).map_err(zip_error)?;
        archive.write_all(&bytes::unwrap(entry.get("data"))?)?;
    }
    let written = archive.finish().map_err(zip_error)?.into_inner();
    bytes::check_size(written.len(), "zip archive")?;
    Ok(bytes::wrap(&written))
}
