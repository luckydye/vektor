//! S3-compatible object storage adapter. Port of `platform/bun/s3BlobStore.ts`.
//!
//! Same object layout as the TS adapter: `<prefix/><spaceId>/<key>`, content
//! addressed uploads at `<2 hex>/<sha256>.<ext>`, path-style addressing unless
//! configured otherwise. Requests are signed with a hand-written SigV4.
//!
//! Deviations (driver artifacts): uploads are single `PUT`s from the staging file
//! with an unsigned payload hash (no multipart), `contentType` is not passed
//! (the `BlobStore` trait has none), and credentials missing from the options fall
//! back to the `AWS_*` environment variables rather than instance metadata.
//! Deliberately no `redirect_url`: every upload is served through the API route so
//! the security headers of served files cannot be bypassed.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::Bytes;
use futures::{StreamExt, TryStreamExt};
use crate::digest::{hmac_sha256, sha256_hex};
use regex::Regex;
use reqwest::{Method, StatusCode};
use tokio::io::AsyncReadExt;

use crate::blob::{
    contained_key, is_safe_space_id, BlobStore, ByteRange, ByteStream, ConditionalPut, ListOptions,
    PutCondition, StoredFileInfo, StoredFileListing, StoredFileStat, StoredUpload,
};
use crate::platform::config::Config;
use crate::{Error, Result};
use crate::time;


const UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";
const DELETE_CONCURRENCY: usize = 32;

#[derive(Debug, Clone)]
pub struct S3StorageOptions {
    pub bucket: String,
    pub endpoint: Option<String>,
    pub region: Option<String>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub session_token: Option<String>,
    /// Path-style addressing by default, which is what MinIO and RustFS speak.
    pub virtual_hosted_style: bool,
    /// Prefixed before every key, for a bucket shared with something else.
    pub prefix: Option<String>,
    /// Where `put_hashed` / `put_stream` stage bytes.
    pub staging_dir: PathBuf,
}

impl S3StorageOptions {
    /// The options for `config`, or `None` when no bucket is configured.
    pub fn from_config(config: &Config) -> Option<Self> {
        let s3 = config.s3.as_ref()?;
        Some(Self {
            bucket: s3.bucket.clone(),
            endpoint: s3.endpoint.clone(),
            region: s3.region.clone(),
            access_key_id: s3.access_key_id.clone(),
            secret_access_key: s3.secret_access_key.clone(),
            session_token: s3.session_token.clone(),
            virtual_hosted_style: s3.virtual_hosted_style,
            prefix: s3.prefix.clone(),
            staging_dir: config.s3_staging_directory(),
        })
    }
}

struct Credentials {
    access_key_id: String,
    secret_access_key: String,
    session_token: Option<String>,
}

pub struct S3BlobStore {
    client: reqwest::Client,
    bucket: String,
    region: String,
    scheme: String,
    /// `host[:port]` of the endpoint, as sent in the `Host` header.
    host: String,
    /// Path of the endpoint URL, no trailing slash (usually empty).
    endpoint_path: String,
    virtual_hosted_style: bool,
    credentials: Option<Credentials>,
    prefix: String,
    staging_dir: PathBuf,
}

/// Objects listed by `list` without a prefix: the hash-prefix layout.
fn content_addressed_key() -> &'static Regex {
    crate::static_regex!(r"^[0-9a-f]{2}/[^/]+$")
}

fn net(error: reqwest::Error) -> Error {
    Error::other(format!("s3: {error}"))
}

/// SigV4 URI encoding: everything but unreserved characters, `/` kept for paths.
fn uri_encode(input: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b'/' if keep_slash => out.push('/'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn from_unix_secs(secs: i64) -> SystemTime {
    if secs >= 0 {
        UNIX_EPOCH + Duration::from_secs(secs as u64)
    } else {
        UNIX_EPOCH
    }
}

/// `YYYYMMDDTHHMMSSZ` and `YYYYMMDD` of a Unix time.
fn amz_timestamps(secs: i64) -> (String, String) {
    let (y, m, d) = time::civil_from_days(secs.div_euclid(86400));
    let rem = secs.rem_euclid(86400);
    let date = format!("{y:04}{m:02}{d:02}");
    let stamp = format!("{date}T{:02}{:02}{:02}Z", rem / 3600, (rem % 3600) / 60, rem % 60);
    (stamp, date)
}

/// `2024-01-02T03:04:05.000Z`, as `ListObjectsV2` reports `LastModified`.
fn parse_iso8601(text: &str) -> Option<SystemTime> {
    let t = text.trim();
    if t.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| t.get(a..b)?.parse::<i64>().ok();
    let secs = time::days_from_civil(num(0, 4)?, num(5, 7)?, num(8, 10)?) * 86400
        + num(11, 13)? * 3600
        + num(14, 16)? * 60
        + num(17, 19)?;
    Some(from_unix_secs(secs))
}

/// `Tue, 15 Nov 1994 08:12:31 GMT`, as `HEAD` reports `Last-Modified`.
fn parse_http_date(text: &str) -> Option<SystemTime> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() < 5 {
        return None;
    }
    let day = parts[1].parse::<i64>().ok()?;
    let month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        .iter()
        .position(|m| *m == parts[2])? as i64
        + 1;
    let year = parts[3].parse::<i64>().ok()?;
    let clock: Vec<i64> = parts[4].split(':').filter_map(|p| p.parse().ok()).collect();
    if clock.len() != 3 {
        return None;
    }
    Some(from_unix_secs(
        time::days_from_civil(year, month, day) * 86400 + clock[0] * 3600 + clock[1] * 60 + clock[2],
    ))
}

fn xml_unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let Some(end) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            e if e.starts_with("#x") => u32::from_str_radix(&e[2..], 16).ok().and_then(char::from_u32),
            e if e.starts_with('#') => e[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(c) => out.push(c),
            None => out.push_str(&tail[..=end]),
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

fn xml_tag(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = block.find(&open)? + open.len();
    let end = block[start..].find(&close)? + start;
    Some(xml_unescape(&block[start..end]))
}

/// One page of a `ListObjectsV2` response.
#[derive(Debug, Default, PartialEq)]
struct ListPage {
    /// `(key, size, last modified)`.
    objects: Vec<(String, u64, SystemTime)>,
    truncated: bool,
    next_token: Option<String>,
}

fn parse_list_response(xml: &str) -> ListPage {
    let mut page = ListPage::default();
    let mut rest = xml;
    while let Some(start) = rest.find("<Contents>") {
        let after = &rest[start + "<Contents>".len()..];
        let Some(end) = after.find("</Contents>") else { break };
        let block = &after[..end];
        if let Some(key) = xml_tag(block, "Key") {
            let size = xml_tag(block, "Size").and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let modified = xml_tag(block, "LastModified")
                .and_then(|s| parse_iso8601(&s))
                .unwrap_or(UNIX_EPOCH);
            page.objects.push((key, size, modified));
        }
        rest = &after[end + "</Contents>".len()..];
    }
    // Pagination fields follow the last `</Contents>`; scan the tail only so a
    // key containing the tag text cannot be mistaken for it.
    page.truncated = xml_tag(rest, "IsTruncated").as_deref() == Some("true");
    page.next_token = xml_tag(rest, "NextContinuationToken").filter(|t| !t.is_empty());
    page
}

impl S3BlobStore {
    pub fn new(options: S3StorageOptions) -> Result<Self> {
        let region = options
            .region
            .clone()
            .or_else(|| std::env::var("AWS_REGION").ok())
            .or_else(|| std::env::var("AWS_DEFAULT_REGION").ok())
            .unwrap_or_else(|| "us-east-1".to_owned());
        let endpoint = options
            .endpoint
            .clone()
            .unwrap_or_else(|| format!("https://s3.{region}.amazonaws.com"));
        let parsed = url::Url::parse(&endpoint)
            .map_err(|e| Error::invalid(format!("invalid S3 endpoint {endpoint}: {e}")))?;
        let host = match (parsed.host_str(), parsed.port()) {
            (Some(h), Some(p)) => format!("{h}:{p}"),
            (Some(h), None) => h.to_owned(),
            _ => return Err(Error::invalid(format!("S3 endpoint has no host: {endpoint}"))),
        };

        let credentials = match (&options.access_key_id, &options.secret_access_key) {
            (Some(id), Some(secret)) => Some(Credentials {
                access_key_id: id.clone(),
                secret_access_key: secret.clone(),
                session_token: options.session_token.clone(),
            }),
            _ => match (std::env::var("AWS_ACCESS_KEY_ID"), std::env::var("AWS_SECRET_ACCESS_KEY")) {
                (Ok(id), Ok(secret)) => Some(Credentials {
                    access_key_id: id,
                    secret_access_key: secret,
                    session_token: options
                        .session_token
                        .clone()
                        .or_else(|| std::env::var("AWS_SESSION_TOKEN").ok()),
                }),
                _ => None,
            },
        };

        let prefix = match &options.prefix {
            Some(p) if !p.is_empty() => format!("{}/", p.trim_end_matches('/')),
            _ => String::new(),
        };

        Ok(Self {
            client: reqwest::Client::new(),
            bucket: options.bucket.clone(),
            region,
            scheme: parsed.scheme().to_owned(),
            host,
            endpoint_path: parsed.path().trim_end_matches('/').to_owned(),
            virtual_hosted_style: options.virtual_hosted_style,
            credentials,
            prefix,
            staging_dir: options.staging_dir.clone(),
        })
    }

    /// The object key for `key` in `space_id`, or `None` when it would escape the space.
    fn object_key(&self, space_id: &str, key: &str) -> Option<String> {
        contained_key(space_id, key).map(|contained| format!("{}{contained}", self.prefix))
    }

    fn write_key(&self, space_id: &str, key: &str) -> Result<String> {
        self.object_key(space_id, key).ok_or_else(|| Error::OutsideSpace(key.to_owned()))
    }

    /// Build, sign and send one request. `object_key` is `None` for bucket-level calls.
    async fn send(
        &self,
        method: Method,
        object_key: Option<&str>,
        query: &[(&str, String)],
        extra_headers: &[(&str, String)],
        payload_hash: &str,
        body: Option<reqwest::Body>,
        content_length: Option<u64>,
    ) -> Result<reqwest::Response> {
        let key_part = object_key.map(|k| uri_encode(k, true)).unwrap_or_default();
        let (host, path) = if self.virtual_hosted_style {
            (format!("{}.{}", self.bucket, self.host), format!("{}/{key_part}", self.endpoint_path))
        } else {
            let tail = if key_part.is_empty() { String::new() } else { format!("/{key_part}") };
            (self.host.clone(), format!("{}/{}{tail}", self.endpoint_path, uri_encode(&self.bucket, false)))
        };

        let mut pairs: Vec<(String, String)> =
            query.iter().map(|(k, v)| (uri_encode(k, false), uri_encode(v, false))).collect();
        pairs.sort();
        let canonical_query =
            pairs.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");

        let mut url = format!("{}://{host}{path}", self.scheme);
        if !canonical_query.is_empty() {
            url.push('?');
            url.push_str(&canonical_query);
        }

        let mut request = self.client.request(method.clone(), &url);
        for (name, value) in extra_headers {
            request = request.header(*name, value);
        }
        if let Some(length) = content_length {
            request = request.header("content-length", length);
        }

        if let Some(creds) = &self.credentials {
            let now = crate::time::now_secs();
            let (stamp, date) = amz_timestamps(now);

            let mut signed: Vec<(String, String)> = vec![
                ("host".into(), host.clone()),
                ("x-amz-content-sha256".into(), payload_hash.to_owned()),
                ("x-amz-date".into(), stamp.clone()),
            ];
            if let Some(token) = &creds.session_token {
                signed.push(("x-amz-security-token".into(), token.clone()));
            }
            signed.sort();
            let canonical_headers: String =
                signed.iter().map(|(k, v)| format!("{k}:{}\n", v.trim())).collect();
            let signed_names = signed.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(";");

            let canonical_request = format!(
                "{}\n{}\n{canonical_query}\n{canonical_headers}\n{signed_names}\n{payload_hash}",
                method.as_str(),
                if path.is_empty() { "/" } else { path.as_str() },
            );
            let scope = format!("{date}/{}/s3/aws4_request", self.region);
            let string_to_sign =
                format!("AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{}", sha256_hex(canonical_request.as_bytes()));

            let k_date = hmac_sha256(format!("AWS4{}", creds.secret_access_key).as_bytes(), &date);
            let k_region = hmac_sha256(&k_date, &self.region);
            let k_service = hmac_sha256(&k_region, "s3");
            let k_signing = hmac_sha256(&k_service, "aws4_request");
            let signature = hex::encode(hmac_sha256(&k_signing, &string_to_sign));

            request = request
                .header("x-amz-content-sha256", payload_hash)
                .header("x-amz-date", &stamp)
                .header(
                    "authorization",
                    format!(
                        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_names}, Signature={signature}",
                        creds.access_key_id
                    ),
                );
            if let Some(token) = &creds.session_token {
                request = request.header("x-amz-security-token", token);
            }
        }

        if let Some(body) = body {
            request = request.body(body);
        }
        request.send().await.map_err(net)
    }

    async fn put_bytes(&self, object_key: &str, data: Bytes, headers: &[(&str, String)]) -> Result<reqwest::Response> {
        let hash = sha256_hex(&data);
        let length = data.len() as u64;
        self.send(Method::PUT, Some(object_key), &[], headers, &hash, Some(reqwest::Body::from(data)), Some(length))
            .await
    }

    /// Upload a staged file with a streamed, unsigned-payload `PUT`.
    async fn put_file(&self, object_key: &str, path: &Path) -> Result<()> {
        let file = tokio::fs::File::open(path).await?;
        let length = file.metadata().await?.len();
        let stream = futures::stream::unfold(file, |mut file| async move {
            let mut buf = vec![0u8; 64 * 1024];
            match file.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok::<Bytes, std::io::Error>(Bytes::from(buf)), file))
                }
                Err(e) => Some((Err(e), file)),
            }
        });
        let response = self
            .send(
                Method::PUT,
                Some(object_key),
                &[],
                &[],
                UNSIGNED_PAYLOAD,
                Some(reqwest::Body::wrap_stream(stream)),
                Some(length),
            )
            .await?;
        if !response.status().is_success() {
            return Err(failed("write", response).await);
        }
        Ok(())
    }

    fn staging_path(&self) -> PathBuf {
        self.staging_dir.join(uuid::Uuid::new_v4().to_string())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: Option<usize>,
    ) -> Result<ListPage> {
        let mut query: Vec<(&str, String)> =
            vec![("list-type", "2".to_owned()), ("prefix", prefix.to_owned())];
        if let Some(token) = cursor {
            query.push(("continuation-token", token.to_owned()));
        }
        if let Some(limit) = limit {
            query.push(("max-keys", limit.to_string()));
        }
        let response = self
            .send(Method::GET, None, &query, &[], &sha256_hex(b""), None, None)
            .await?;
        if !response.status().is_success() {
            return Err(failed("list", response).await);
        }
        Ok(parse_list_response(&response.text().await.map_err(net)?))
    }
}

async fn failed(action: &str, response: reqwest::Response) -> Error {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    Error::other(format!("s3 {action} failed with {status}: {body}"))
}

#[async_trait]
impl BlobStore for S3BlobStore {
    async fn put(&self, space_id: &str, key: &str, data: Bytes) -> Result<String> {
        let object_key = self.write_key(space_id, key)?;
        let response = self.put_bytes(&object_key, data, &[]).await?;
        if !response.status().is_success() {
            return Err(failed("write", response).await);
        }
        Ok(self.url(space_id, key))
    }

    /// Conditional writes via `If-Match` / `If-None-Match` headers; the signature
    /// covers neither, and the server enforces them.
    async fn put_conditional(
        &self,
        space_id: &str,
        key: &str,
        data: Bytes,
        condition: PutCondition,
    ) -> Result<ConditionalPut> {
        let object_key = self.write_key(space_id, key)?;
        let header = match condition {
            PutCondition::IfMatch(etag) => ("if-match", etag),
            PutCondition::IfNoneMatch => ("if-none-match", "*".to_owned()),
        };
        let response = self.put_bytes(&object_key, data, &[header]).await?;
        let status = response.status();

        // 412 is the condition failing. 404 is `If-Match` against a key that is
        // no longer there, which is the same answer: what the caller read is gone.
        if status == StatusCode::PRECONDITION_FAILED || status == StatusCode::NOT_FOUND {
            return Ok(ConditionalPut::Conflict);
        }
        if !status.is_success() {
            return Err(failed("conditional write", response).await);
        }
        if let Some(etag) = response.headers().get("etag").and_then(|v| v.to_str().ok()) {
            return Ok(ConditionalPut::Stored { etag: etag.to_owned() });
        }
        // Some implementations omit it on the response; ask rather than guess.
        Ok(match self.stat(space_id, key).await? {
            Some(written) => ConditionalPut::Stored { etag: written.etag },
            None => ConditionalPut::Conflict,
        })
    }

    /// Staged on local disk: the key follows from the hash of the whole body.
    async fn put_hashed(
        &self,
        space_id: &str,
        extension: &str,
        body: ByteStream,
    ) -> Result<StoredUpload> {
        if !is_safe_space_id(space_id) {
            return Err(Error::OutsideSpace(space_id.to_owned()));
        }
        let staged = self.staging_path();
        if let Some(parent) = staged.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let result: Result<StoredUpload> = async {
            let (key, size) = crate::blob::stage_upload(&staged, body, extension).await?;
            // Only a hostile extension can escape; fail rather than report a URL
            // for bytes nobody can serve.
            let object_key = self.write_key(space_id, &key)?;
            self.put_file(&object_key, &staged).await?;
            Ok(StoredUpload { url: self.url(space_id, &key), key, size })
        }
        .await;

        let _ = tokio::fs::remove_file(&staged).await;
        result
    }

    /// Staged on local disk, so an aborted stream never reaches the bucket.
    async fn put_stream(&self, space_id: &str, key: &str, body: ByteStream) -> Result<()> {
        let object_key = self.write_key(space_id, key)?;
        let staged = self.staging_path();
        if let Some(parent) = staged.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let result: Result<()> = async {
            crate::blob::write_stream(&staged, body).await?;
            self.put_file(&object_key, &staged).await
        }
        .await;

        let _ = tokio::fs::remove_file(&staged).await;
        result
    }

    async fn read(&self, space_id: &str, key: &str) -> Result<Option<Bytes>> {
        let Some(object_key) = self.object_key(space_id, key) else { return Ok(None) };
        let response = match self
            .send(Method::GET, Some(&object_key), &[], &[], &sha256_hex(b""), None, None)
            .await
        {
            Ok(response) if response.status().is_success() => response,
            _ => return Ok(None),
        };
        Ok(response.bytes().await.ok())
    }

    async fn stat(&self, space_id: &str, key: &str) -> Result<Option<StoredFileStat>> {
        let Some(object_key) = self.object_key(space_id, key) else { return Ok(None) };
        let response = match self
            .send(Method::HEAD, Some(&object_key), &[], &[], &sha256_hex(b""), None, None)
            .await
        {
            Ok(response) if response.status().is_success() => response,
            _ => return Ok(None),
        };
        let headers = response.headers();
        let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
        let size = text("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
        let updated_at =
            text("last-modified").and_then(|v| parse_http_date(&v)).unwrap_or(UNIX_EPOCH);
        Ok(Some(StoredFileStat { size, updated_at, etag: text("etag").unwrap_or_default() }))
    }

    async fn read_stream(
        &self,
        space_id: &str,
        key: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<ByteStream>> {
        let Some(object_key) = self.object_key(space_id, key) else { return Ok(None) };
        // A miss has to be answerable before a stream is handed out: by the time
        // a GET fails, the body is already the response.
        if self.stat(space_id, key).await?.is_none() {
            return Ok(None);
        }
        // `ByteRange` is inclusive of both ends, as is HTTP's.
        let headers: Vec<(&str, String)> = match range {
            Some(r) => vec![("range", format!("bytes={}-{}", r.start, r.end))],
            None => Vec::new(),
        };
        let response = match self
            .send(Method::GET, Some(&object_key), &[], &headers, &sha256_hex(b""), None, None)
            .await
        {
            Ok(response) if response.status().is_success() => response,
            _ => return Ok(None),
        };
        let stream = response
            .bytes_stream()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()));
        Ok(Some(Box::pin(stream)))
    }

    async fn delete(&self, space_id: &str, key: &str) -> Result<()> {
        let Some(object_key) = self.object_key(space_id, key) else { return Ok(()) };
        let _ = self
            .send(Method::DELETE, Some(&object_key), &[], &[], &sha256_hex(b""), None, None)
            .await;
        Ok(())
    }

    /// Listed and deleted in pages: a space's objects are unbounded and the bucket
    /// has no directory to unlink. Covers every prefix the space stores under. A
    /// key that could not be deleted fails the call; whatever did go is gone, so
    /// a retry resumes.
    async fn delete_all(&self, space_id: &str) -> Result<()> {
        if !is_safe_space_id(space_id) {
            return Ok(());
        }
        let prefix = format!("{}{space_id}/", self.prefix);
        let mut failed_keys: Vec<String> = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = self.list_page(&prefix, cursor.as_deref(), None).await?;
            let results: Vec<(String, bool)> = futures::stream::iter(page.objects.into_iter().map(|(key, _, _)| key))
                .map(|key| async move {
                    let ok = match self
                        .send(Method::DELETE, Some(&key), &[], &[], &sha256_hex(b""), None, None)
                        .await
                    {
                        Ok(response) => {
                            response.status().is_success() || response.status() == StatusCode::NOT_FOUND
                        }
                        Err(_) => false,
                    };
                    (key, ok)
                })
                .buffer_unordered(DELETE_CONCURRENCY)
                .collect()
                .await;
            failed_keys.extend(results.into_iter().filter(|(_, ok)| !ok).map(|(key, _)| key));

            // Without the token a truncated page would loop on the same keys forever.
            cursor = if page.truncated { page.next_token } else { None };
            if cursor.is_none() {
                break;
            }
        }

        if !failed_keys.is_empty() {
            let listed = failed_keys.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
            return Err(Error::other(format!(
                "Could not delete {} object(s) under {prefix}: {listed}{}",
                failed_keys.len(),
                if failed_keys.len() > 5 { ", ..." } else { "" }
            )));
        }
        Ok(())
    }

    async fn list(&self, space_id: &str, options: ListOptions) -> Result<StoredFileListing> {
        if !is_safe_space_id(space_id) {
            return Ok(StoredFileListing::default());
        }
        let base = format!("{}{space_id}/", self.prefix);
        let prefix = match &options.prefix {
            None => base.clone(),
            Some(p) => format!("{base}{p}"),
        };
        let page = self.list_page(&prefix, options.cursor.as_deref(), options.limit).await?;

        let mut files = Vec::new();
        for (object_key, size, updated_at) in page.objects {
            let key = object_key.get(base.len()..).unwrap_or("").to_owned();
            // Without an explicit prefix the listing is the uploads layout alone.
            if options.prefix.is_none() && !content_addressed_key().is_match(&key) {
                continue;
            }
            files.push(StoredFileInfo { key, size, updated_at });
        }

        // `max-keys` counts objects before that filter, so a page can come back
        // short while more remain: the cursor, not the count, says whether it did.
        let cursor = if page.truncated { page.next_token } else { None };
        Ok(StoredFileListing { files, cursor })
    }
}

/// S3-compatible storage when a bucket is configured.
pub fn create_s3_blob_store(options: S3StorageOptions) -> Result<Arc<dyn BlobStore>> {
    Ok(Arc::new(S3BlobStore::new(options)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_like_sigv4() {
        assert_eq!(uri_encode("a b/c+d~e", true), "a%20b/c%2Bd~e");
        assert_eq!(uri_encode("a/b", false), "a%2Fb");
    }

    #[test]
    fn civil_dates_round_trip() {
        assert_eq!(time::days_from_civil(1970, 1, 1), 0);
        assert_eq!(time::civil_from_days(0), (1970, 1, 1));
        assert_eq!(time::civil_from_days(time::days_from_civil(2024, 2, 29)), (2024, 2, 29));
        assert_eq!(amz_timestamps(1_700_000_000), ("20231114T221320Z".into(), "20231114".into()));
    }

    #[test]
    fn parses_dates() {
        let iso = parse_iso8601("2023-11-14T22:13:20.000Z").unwrap();
        assert_eq!(iso.duration_since(UNIX_EPOCH).unwrap().as_secs(), 1_700_000_000);
        let http = parse_http_date("Tue, 14 Nov 2023 22:13:20 GMT").unwrap();
        assert_eq!(http, iso);
    }

    #[test]
    fn parses_listing() {
        let xml = "<ListBucketResult><Name>b</Name><Contents><Key>s1/ab/x&amp;y.png</Key>\
            <LastModified>2023-11-14T22:13:20.000Z</LastModified><Size>12</Size></Contents>\
            <Contents><Key>s1/cd/z.png</Key><LastModified>2023-11-14T22:13:20.000Z</LastModified>\
            <Size>3</Size></Contents><IsTruncated>true</IsTruncated>\
            <NextContinuationToken>tok</NextContinuationToken></ListBucketResult>";
        let page = parse_list_response(xml);
        assert_eq!(page.objects.len(), 2);
        assert_eq!(page.objects[0].0, "s1/ab/x&y.png");
        assert_eq!(page.objects[0].1, 12);
        assert!(page.truncated);
        assert_eq!(page.next_token.as_deref(), Some("tok"));
    }

    #[test]
    fn content_addressed_layout() {
        assert!(content_addressed_key().is_match("ab/hash.png"));
        assert!(!content_addressed_key().is_match("series/x/y"));
        assert!(!content_addressed_key().is_match("AB/hash.png"));
    }
}
