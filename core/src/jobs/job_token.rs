//! Job tokens: port of `server/src/jobs/jobToken.ts`. The credential a job,
//! agent or bot acting inside a space calls the instance with. Each is a JWT
//! (EdDSA / Ed25519) the instance signs as an OIDC-style workload identity
//! issuer; anyone holding the public key set ([`JobTokenKey::jwks`], served by
//! the TS at `/.well-known/jwks.json`) can verify one.
//!
//! The interoperability contract with the TS server:
//! * Signing key: the Ed25519 seed is `HKDF-SHA256(ikm = AUTH_SECRET (trimmed),
//!   salt = "vektor", info = "job-token-ed25519", 32 bytes)`.
//! * `kid`: the first 16 characters of base64url(SHA-256(`x`)), where `x` is the
//!   base64url public key as it appears in the JWK.
//! * Header `{"alg":"EdDSA","typ":"JWT","kid":..}`; claims [`JobTokenClaims`] in
//!   that field order; segments base64url without padding.
//! * Verification: `alg` and `kid` must match, the signature must verify, `aud`
//!   must be `vektor-api`, `space_id` the space and `exp` in the future. `iss` is
//!   not compared (it differs between the processes of one instance).
//!
//! `AUTH_SECRET`, the issuer origin and the clock are parameters. Deriving the
//! key is cheap but callers that mint often should keep the [`JobTokenKey`]
//! (the TS caches it per secret). Verifying a token does not record its
//! attribution on the current request as the TS does (`noteRequestAttribution`);
//! the parsed attribution is returned for the caller to note.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::acl::apps::Attribution;
use crate::digest::hmac_sha256;
use crate::{time, wire};
use crate::{Error, Result};

/// How long a job token stays valid after it was minted.
pub const JOB_TOKEN_TTL_SECONDS: i64 = 24 * 60 * 60;

/// The `aud` of a job token: the instance's own API.
const AUDIENCE: &str = "vektor-api";

/// The claims of a job token, in the order the TS writes them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobTokenClaims {
    #[serde(default)]
    pub iss: String,
    pub aud: String,
    /// The user the job acts for, or `space:<id>` for the space's own background work.
    #[serde(default)]
    pub sub: String,
    #[serde(default)]
    pub iat: i64,
    pub exp: i64,
    #[serde(default)]
    pub jti: String,
    pub space_id: String,
    /// Absent on the space's own background work, which acts for no user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub attribution: Attribution,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedJobToken {
    pub user_id: Option<String>,
    pub attribution: Attribution,
}

/// The instance's job token signing key, derived from `AUTH_SECRET`.
pub struct JobTokenKey {
    key_pair: Ed25519KeyPair,
    /// The base64url public key (`x` of the JWK).
    x: String,
    kid: String,
}

impl std::fmt::Debug for JobTokenKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JobTokenKey").field("kid", &self.kid).finish_non_exhaustive()
    }
}

/// HKDF-SHA256 (RFC 5869) with a 32-byte output: one expand block.
fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let prk = hmac_sha256(salt, ikm);
    let mut block = Vec::with_capacity(info.len() + 1);
    block.extend_from_slice(info);
    block.push(1);
    hmac_sha256(&prk, block)
}

impl JobTokenKey {
    /// Derive the key from `AUTH_SECRET`. Fails closed when it is unset or blank:
    /// an empty secret would derive a key anyone can derive.
    pub fn from_secret(auth_secret: Option<&str>) -> Result<Self> {
        let secret = auth_secret.map(str::trim).unwrap_or("");
        if secret.is_empty() {
            return Err(Error::other("AUTH_SECRET must be configured to sign job tokens"));
        }
        let seed = hkdf_sha256_32(secret.as_bytes(), b"vektor", b"job-token-ed25519");
        let key_pair = Ed25519KeyPair::from_seed_unchecked(&seed)
            .map_err(|e| Error::other(format!("job token key: {e}")))?;
        let x = URL_SAFE_NO_PAD.encode(key_pair.public_key().as_ref());
        let kid = URL_SAFE_NO_PAD.encode(Sha256::digest(x.as_bytes()))[..16].to_owned();
        Ok(Self { key_pair, x, kid })
    }

    pub fn kid(&self) -> &str {
        &self.kid
    }

    /// The public key set job tokens verify against, as the TS serves it at
    /// `/.well-known/jwks.json` (same keys in the same order).
    pub fn jwks(&self) -> Value {
        json!({
            "keys": [{ "crv": "Ed25519", "x": self.x, "kty": "OKP", "kid": self.kid, "alg": "EdDSA", "use": "sig" }]
        })
    }

    fn public_key(&self) -> &[u8] {
        self.key_pair.public_key().as_ref()
    }
}

/// The issuer job tokens name: `SITE_URL` without a trailing slash, else the
/// instance's local origin (`getLocalOrigin()` in TS).
pub fn job_token_issuer(site_url: Option<&str>, local_origin: &str) -> String {
    let site = site_url.map(str::trim).unwrap_or("");
    let site = site.strip_suffix('/').unwrap_or(site);
    if site.is_empty() { local_origin.to_owned() } else { site.to_owned() }
}

fn encode_segment(value: &impl Serialize) -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(value)?))
}

fn decode_segment(segment: &str) -> Option<Vec<u8>> {
    wire::decode_base64(segment)
}

/// Mint a job token scoped to `space_id`, acting for `user_id` (or for the space
/// itself when `None`), and crediting the app that acts with it.
pub fn create_job_token(
    key: &JobTokenKey,
    issuer: &str,
    space_id: &str,
    user_id: Option<&str>,
    attribution: &Attribution,
) -> Result<String> {
    let jti = uuid::Uuid::new_v4().to_string();
    create_job_token_at(key, issuer, space_id, user_id, attribution, time::now_secs(), &jti)
}

/// [`create_job_token`] with an explicit issue time (Unix seconds) and token id.
pub fn create_job_token_at(
    key: &JobTokenKey,
    issuer: &str,
    space_id: &str,
    user_id: Option<&str>,
    attribution: &Attribution,
    iat: i64,
    jti: &str,
) -> Result<String> {
    let claims = JobTokenClaims {
        iss: issuer.to_owned(),
        aud: AUDIENCE.to_owned(),
        sub: user_id.map_or_else(|| format!("space:{space_id}"), str::to_owned),
        iat,
        exp: iat + JOB_TOKEN_TTL_SECONDS,
        jti: jti.to_owned(),
        space_id: space_id.to_owned(),
        user_id: user_id.filter(|id| !id.is_empty()).map(str::to_owned),
        attribution: attribution.clone(),
    };
    let header = json!({ "alg": "EdDSA", "typ": "JWT", "kid": key.kid });
    let input = format!("{}.{}", encode_segment(&header)?, encode_segment(&claims)?);
    let signature = URL_SAFE_NO_PAD.encode(key.key_pair.sign(input.as_bytes()).as_ref());
    Ok(format!("{input}.{signature}"))
}

/// A job token's claims, read without verifying it. Only for a holder deciding
/// what to offer with a token it was handed; nothing may be granted on it.
pub fn read_job_token_claims(token: &str) -> Option<JobTokenClaims> {
    let payload = token.split('.').nth(1).filter(|p| !p.is_empty())?;
    serde_json::from_slice(&decode_segment(payload)?).ok()
}

fn verified_claims(key: &JobTokenKey, token: &str, space_id: &str, now_secs: i64) -> Option<JobTokenClaims> {
    let [header, payload, signature] = match token.split('.').collect::<Vec<_>>()[..] {
        [a, b, c] => [a, b, c],
        _ => return None,
    };
    let parsed_header: Value = serde_json::from_slice(&decode_segment(header)?).ok()?;
    if parsed_header.get("alg").and_then(Value::as_str) != Some("EdDSA")
        || parsed_header.get("kid").and_then(Value::as_str) != Some(key.kid.as_str())
    {
        return None;
    }
    let signature = decode_segment(signature)?;
    UnparsedPublicKey::new(&ED25519, key.public_key())
        .verify(format!("{header}.{payload}").as_bytes(), &signature)
        .ok()?;

    let claims = read_job_token_claims(token)?;
    if claims.aud != AUDIENCE || claims.space_id != space_id || claims.exp <= now_secs {
        return None;
    }
    Some(claims)
}

/// Verify a job token minted by [`create_job_token`] for `space_id`.
pub fn verify_job_token(key: &JobTokenKey, token: &str, space_id: &str) -> bool {
    verified_claims(key, token, space_id, time::now_secs()).is_some()
}

/// Verify a job token minted by [`create_job_token`] for `space_id`; `None` for
/// a malformed, forged, foreign or expired one. The caller notes the returned
/// attribution on the current request.
pub fn parse_job_token(key: &JobTokenKey, token: &str, space_id: &str) -> Option<ParsedJobToken> {
    parse_job_token_at(key, token, space_id, time::now_secs())
}

/// [`parse_job_token`] against an explicit clock (Unix seconds).
pub fn parse_job_token_at(
    key: &JobTokenKey,
    token: &str,
    space_id: &str,
    now_secs: i64,
) -> Option<ParsedJobToken> {
    let claims = verified_claims(key, token, space_id, now_secs)?;
    Some(ParsedJobToken { user_id: claims.user_id, attribution: claims.attribution })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::apps::OnBehalfOf;

    const SECRET: &str = "test-secret";
    const ISSUER: &str = "http://127.0.0.1:8080";

    // Minted by `createJobToken` of the TS server with `AUTH_SECRET=test-secret`.
    const TS_USER_TOKEN: &str = "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6IldNRlM2VDhjQjBWdFZ3aHEifQ.eyJpc3MiOiJodHRwOi8vMTI3LjAuMC4xOjgwODAiLCJhdWQiOiJ2ZWt0b3ItYXBpIiwic3ViIjoidXNlcl8xIiwiaWF0IjoxNzk2NTE5NTUzLCJleHAiOjE3OTY2MDU5NTMsImp0aSI6Ijg1ZmZjMjQyLWFhMWMtNDcyNS1iZmU1LTkzNDU2NDEyNGI4OSIsInNwYWNlX2lkIjoic3BhY2VfMSIsInVzZXJfaWQiOiJ1c2VyXzEiLCJhdHRyaWJ1dGlvbiI6eyJhcHAiOiJhZ2VudCJ9fQ.OQrZhJcUuy891sbR9awH6xmwAUXoRatrYu5Quv3naKc1HSrM2bQ_hvUkMecuizUrPa-c2PS_SL-cd1qPBCmkAw";
    const TS_SPACE_TOKEN: &str = "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6IldNRlM2VDhjQjBWdFZ3aHEifQ.eyJpc3MiOiJodHRwOi8vMTI3LjAuMC4xOjgwODAiLCJhdWQiOiJ2ZWt0b3ItYXBpIiwic3ViIjoic3BhY2U6c3BhY2VfMSIsImlhdCI6MTc5NjUxOTU1MywiZXhwIjoxNzk2NjA1OTUzLCJqdGkiOiIxOWUwMmNhZC01ZmE2LTQyOWEtYmMwYS04MDcxMmNkOTRmNjEiLCJzcGFjZV9pZCI6InNwYWNlXzEiLCJhdHRyaWJ1dGlvbiI6eyJhcHAiOiJleHRfMSIsIm9uQmVoYWxmT2YiOnsidXNlcklkIjoidXNlcl8yIiwibmFtZSI6IkFubiJ9fX0.NVbHYGft2tAm7tkwTdrmF8paZahCGwhHgSK0Z2CgP9rHnVnXkT0McDpbU1d1KBrYBUIFcedYLntU4sFuIHVMBA";
    const TS_IAT: i64 = 1_796_519_553;

    fn key() -> JobTokenKey {
        JobTokenKey::from_secret(Some(SECRET)).unwrap()
    }

    fn agent() -> Attribution {
        Attribution { app: "agent".into(), on_behalf_of: None }
    }

    fn ext() -> Attribution {
        Attribution {
            app: "ext_1".into(),
            on_behalf_of: Some(OnBehalfOf { user_id: Some("user_2".into()), name: "Ann".into() }),
        }
    }

    #[test]
    fn hkdf_rfc5869_case_3() {
        // RFC 5869 A.3 (empty salt and info), first 32 bytes of the OKM.
        let okm = hkdf_sha256_32(&[0x0b; 22], b"", b"");
        assert_eq!(hex::encode(okm), "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d");
    }

    #[test]
    fn same_key_and_jwks_as_ts() {
        assert_eq!(
            key().jwks(),
            json!({ "keys": [{
                "crv": "Ed25519",
                "x": "1SbFbhTB-5VcyVN1LwfBEDNXMWxjQNY_OBioNrop09Y",
                "kty": "OKP",
                "kid": "WMFS6T8cB0VtVwhq",
                "alg": "EdDSA",
                "use": "sig",
            }]})
        );
    }

    #[test]
    fn mints_byte_identical_tokens_to_ts() {
        let k = key();
        let user = create_job_token_at(
            &k, ISSUER, "space_1", Some("user_1"), &agent(), TS_IAT,
            "85ffc242-aa1c-4725-bfe5-934564124b89",
        )
        .unwrap();
        assert_eq!(user, TS_USER_TOKEN);
        let space = create_job_token_at(
            &k, ISSUER, "space_1", None, &ext(), TS_IAT, "19e02cad-5fa6-429a-bc0a-80712cd94f61",
        )
        .unwrap();
        assert_eq!(space, TS_SPACE_TOKEN);
    }

    #[test]
    fn verifies_ts_tokens() {
        let k = key();
        let now = TS_IAT + 10;
        let user = parse_job_token_at(&k, TS_USER_TOKEN, "space_1", now).unwrap();
        assert_eq!(user, ParsedJobToken { user_id: Some("user_1".into()), attribution: agent() });
        let space = parse_job_token_at(&k, TS_SPACE_TOKEN, "space_1", now).unwrap();
        assert_eq!(space, ParsedJobToken { user_id: None, attribution: ext() });
        let claims = read_job_token_claims(TS_SPACE_TOKEN).unwrap();
        assert_eq!(claims.sub, "space:space_1");
        assert_eq!(claims.exp, TS_IAT + JOB_TOKEN_TTL_SECONDS);
    }

    #[test]
    fn round_trip_and_rejections() {
        let k = key();
        let token = create_job_token(&k, ISSUER, "space_1", Some("user_1"), &agent()).unwrap();
        assert!(verify_job_token(&k, &token, "space_1"));
        let parsed = parse_job_token(&k, &token, "space_1").unwrap();
        assert_eq!(parsed.user_id.as_deref(), Some("user_1"));

        let now = TS_IAT + 10;
        // Another space, another secret, expiry and tampering all fail.
        assert!(parse_job_token_at(&k, TS_USER_TOKEN, "space_2", now).is_none());
        let other = JobTokenKey::from_secret(Some("other")).unwrap();
        assert!(parse_job_token_at(&other, TS_USER_TOKEN, "space_1", now).is_none());
        assert!(parse_job_token_at(&k, TS_USER_TOKEN, "space_1", TS_IAT + JOB_TOKEN_TTL_SECONDS).is_none());
        let mut parts: Vec<String> = TS_USER_TOKEN.split('.').map(str::to_owned).collect();
        let mut claims = read_job_token_claims(TS_USER_TOKEN).unwrap();
        claims.user_id = Some("user_2".into());
        parts[1] = encode_segment(&claims).unwrap();
        assert!(parse_job_token_at(&k, &parts.join("."), "space_1", now).is_none());
    }

    #[test]
    fn malformed_and_unconfigured() {
        let k = key();
        assert!(parse_job_token_at(&k, "nope", "s", 10).is_none());
        assert!(parse_job_token_at(&k, "x.y", "s", 10).is_none());
        assert!(parse_job_token_at(&k, "a.b.c.d", "s", 10).is_none());
        assert!(read_job_token_claims("x").is_none());
        assert!(JobTokenKey::from_secret(None).is_err());
        assert!(JobTokenKey::from_secret(Some("  ")).is_err());
        // The secret is trimmed like the TS does.
        assert_eq!(JobTokenKey::from_secret(Some(" test-secret\n")).unwrap().kid(), k.kid());
    }

    #[test]
    fn issuer() {
        assert_eq!(job_token_issuer(Some(" https://v.example/ "), "http://l"), "https://v.example");
        assert_eq!(job_token_issuer(Some(""), "http://l"), "http://l");
        assert_eq!(job_token_issuer(None, "http://l"), "http://l");
    }
}
