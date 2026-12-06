//! `vektor+https://host/<space>/<document>` document addresses.
//! Port of `server/src/documents/address.ts`.
//!
//! There is no URL library here, so this handles exactly the shape the TS
//! produces and accepts: scheme, host (with optional port), a two-segment path
//! and an optional `href` query parameter. Differences from `new URL`: the host
//! is lowercased but not IDNA-processed, and the parse is not memoized.

use serde::Serialize;

use crate::wire::{decode_uri_component, encode_uri_component};
use crate::{Error, Result};

pub type VektorDocumentAddress = String;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedVektorDocumentAddress {
    pub address: VektorDocumentAddress,
    pub origin: String,
    pub space_id: String,
    pub document_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
}

/// `application/x-www-form-urlencoded` serialization of one value.
fn form_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"*-._".contains(&byte) {
            out.push(byte as char);
        } else if byte == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn form_decode(value: &str) -> Option<String> {
    decode_uri_component(&value.replace('+', " "))
}

struct SplitUrl<'a> {
    scheme: &'a str,
    host: &'a str,
    path: &'a str,
    query: Option<&'a str>,
    fragment: Option<&'a str>,
}

/// `scheme://host/path?query#fragment`; `None` when there is no authority.
fn split_url(url: &str) -> Option<SplitUrl<'_>> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty()
        || !scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
    {
        return None;
    }
    let (rest, fragment) = match rest.split_once('#') {
        Some((before, fragment)) => (before, Some(fragment)),
        None => (rest, None),
    };
    let (rest, query) = match rest.split_once('?') {
        Some((before, query)) => (before, Some(query)),
        None => (rest, None),
    };
    let (host, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    // Credentials are not part of the host.
    let host = host.rsplit('@').next().unwrap_or(host);
    Some(SplitUrl { scheme, host, path, query, fragment })
}

pub fn create_vektor_document_address(
    origin: &str,
    space_id: &str,
    document_id: &str,
    href: Option<&str>,
) -> Result<VektorDocumentAddress> {
    let parts = split_url(origin)
        .ok_or_else(|| Error::invalid(format!("Invalid URL: {origin}")))?;
    let protocol = parts.scheme.to_lowercase();
    if protocol != "http" && protocol != "https" {
        // Any other scheme is read as https, like the TS.
    }
    let mut host = parts.host.to_lowercase();
    // A special scheme drops its default port.
    if protocol == "http" {
        host = host.strip_suffix(":80").map(str::to_owned).unwrap_or(host);
    } else if protocol == "https" {
        host = host.strip_suffix(":443").map(str::to_owned).unwrap_or(host);
    }
    if host.is_empty() {
        return Err(Error::invalid(format!("Invalid URL: {origin}")));
    }
    let scheme = if protocol == "http" { "vektor+http:" } else { "vektor+https:" };
    let mut address = format!(
        "{scheme}//{host}/{}/{}",
        encode_uri_component(space_id),
        encode_uri_component(document_id)
    );
    if let Some(href) = href.filter(|h| !h.is_empty()) {
        address.push_str("?href=");
        address.push_str(&form_encode(href));
    }
    Ok(address)
}

/// Parse an address; `None` for anything that is not one.
pub fn parse_vektor_document_address(
    address: Option<&str>,
) -> Option<ParsedVektorDocumentAddress> {
    let address = address.filter(|a| !a.is_empty())?;
    parse_address(address)
}

fn parse_address(address: &str) -> Option<ParsedVektorDocumentAddress> {
    let parts = split_url(address)?;
    let scheme = parts.scheme.to_lowercase();
    let origin_scheme = match scheme.as_str() {
        "vektor+http" => "http:",
        "vektor+https" => "https:",
        _ => return None,
    };
    if parts.host.is_empty() {
        return None;
    }
    let host = parts.host.to_lowercase();

    let mut path_parts: Vec<String> = Vec::new();
    for segment in parts.path.split('/').filter(|s| !s.is_empty()) {
        path_parts.push(decode_uri_component(segment)?);
    }
    let space_id = path_parts.first().filter(|s| !s.is_empty())?.clone();
    let document_id = path_parts.get(1).filter(|s| !s.is_empty())?.clone();

    let href = parts.query.and_then(|query| {
        query.split('&').find_map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            if form_decode(name).as_deref() == Some("href") {
                form_decode(value)
            } else {
                None
            }
        })
    });
    let href = href.filter(|h| !h.is_empty());

    let mut normalized = format!("{scheme}://{host}{}", if parts.path.is_empty() { "/" } else { parts.path });
    if let Some(query) = parts.query {
        normalized.push('?');
        normalized.push_str(query);
    }
    if let Some(fragment) = parts.fragment {
        normalized.push('#');
        normalized.push_str(fragment);
    }

    Some(ParsedVektorDocumentAddress {
        address: normalized,
        origin: format!("{origin_scheme}//{host}"),
        space_id,
        document_id,
        href,
    })
}

pub fn vektor_document_address_origin(address: Option<&str>) -> Option<String> {
    parse_vektor_document_address(address).map(|parsed| parsed.origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let address = create_vektor_document_address(
            "https://Example.com:443",
            "space 1",
            "doc_1",
            Some("a b/c"),
        )
        .unwrap();
        assert_eq!(address, "vektor+https://example.com/space%201/doc_1?href=a+b%2Fc");
        let parsed = parse_vektor_document_address(Some(&address)).unwrap();
        assert_eq!(parsed.origin, "https://example.com");
        assert_eq!(parsed.space_id, "space 1");
        assert_eq!(parsed.document_id, "doc_1");
        assert_eq!(parsed.href.as_deref(), Some("a b/c"));
    }

    #[test]
    fn rejects_foreign_addresses() {
        assert!(parse_vektor_document_address(Some("https://example.com/a/b")).is_none());
        assert!(parse_vektor_document_address(Some("vektor+https://example.com/only")).is_none());
        assert!(parse_vektor_document_address(None).is_none());
        assert_eq!(
            vektor_document_address_origin(Some("vektor+http://localhost:3000/s/d")).as_deref(),
            Some("http://localhost:3000")
        );
    }
}
