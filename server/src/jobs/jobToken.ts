/**
 * Job tokens: the credential a job, agent or bot acting inside a space calls
 * this instance with. Each is a JWT (EdDSA) this instance signs as an OIDC-style
 * workload identity issuer, so anyone holding the public key set served at
 * `/.well-known/jwks.json` can verify one without a shared secret.
 *
 * The signing key is derived from `AUTH_SECRET`: every process of an instance
 * signs with the same key without storing one, and rotating the secret rotates it.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  type KeyObject,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import type { Attribution } from "#acl/apps.ts";
import { noteRequestAttribution } from "#acl/attribution.ts";
import { config, getLocalOrigin } from "#config";

/** How long a job token stays valid after it was minted. */
export const JOB_TOKEN_TTL_SECONDS = 24 * 60 * 60;

/** The `aud` of a job token: this instance's own API. */
const AUDIENCE = "vektor-api";

/** PKCS#8 DER prefix of an Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface JobTokenClaims {
  iss: string;
  aud: string;
  /** The user the job acts for, or `space:<id>` for the space's own background work. */
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  space_id: string;
  /** Absent on the space's own background work, which acts for no user. */
  user_id?: string;
  attribution: Attribution;
}

type ParsedJobToken = {
  userId: string | null;
  attribution: Attribution;
};

type SigningKey = { privateKey: KeyObject; publicKey: KeyObject; kid: string };

let signingKey: { secret: string; key: SigningKey } | undefined;

function currentSigningKey(): SigningKey {
  const secret = config().AUTH_SECRET?.trim();
  // Fail closed: an empty secret would derive a key anyone can derive.
  if (!secret) {
    throw new Error("AUTH_SECRET must be configured to sign job tokens");
  }
  if (signingKey?.secret === secret) return signingKey.key;

  const seed = Buffer.from(hkdfSync("sha256", secret, "vektor", "job-token-ed25519", 32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey({
    key: privateKey.export({ format: "jwk" }),
    format: "jwk",
  });
  const x = publicKey.export({ format: "jwk" }).x as string;
  const kid = createHash("sha256").update(x).digest("base64url").slice(0, 16);
  signingKey = { secret, key: { privateKey, publicKey, kid } };
  return signingKey.key;
}

/** The issuer job tokens name: this instance's public origin. */
export function jobTokenIssuer(): string {
  return config().SITE_URL?.trim().replace(/\/$/, "") || getLocalOrigin();
}

/** The public key set job tokens verify against, as served at `/.well-known/jwks.json`. */
export function jobTokenJwks(): { keys: Record<string, unknown>[] } {
  const { publicKey, kid } = currentSigningKey();
  return {
    keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "EdDSA", use: "sig" }],
  };
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Mint a job token scoped to `spaceId`, acting for `userId` (or for the space
 * itself when null), and crediting the app that acts with it.
 */
export function createJobToken(
  spaceId: string,
  userId: string | null,
  attribution: Attribution,
): string {
  const { privateKey, kid } = currentSigningKey();
  const iat = Math.floor(Date.now() / 1000);
  const claims: JobTokenClaims = {
    iss: jobTokenIssuer(),
    aud: AUDIENCE,
    sub: userId ?? `space:${spaceId}`,
    iat,
    exp: iat + JOB_TOKEN_TTL_SECONDS,
    jti: randomUUID(),
    space_id: spaceId,
    ...(userId ? { user_id: userId } : {}),
    attribution,
  };
  const input = `${encodeSegment({ alg: "EdDSA", typ: "JWT", kid })}.${encodeSegment(claims)}`;
  const signature = sign(null, Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${signature}`;
}

/**
 * A job token's claims, read without verifying it. Only for a holder deciding
 * what to offer with a token it was handed; nothing may be granted on it.
 */
export function readJobTokenClaims(token: string): JobTokenClaims | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** Verify a job token minted by {@link createJobToken} for `spaceId`. */
export function verifyJobToken(token: string, spaceId: string): boolean {
  return verifiedClaims(token, spaceId) !== null;
}

function verifiedClaims(token: string, spaceId: string): JobTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];

  const { publicKey, kid } = currentSigningKey();
  let parsedHeader: { alg?: unknown; kid?: unknown };
  try {
    parsedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (parsedHeader.alg !== "EdDSA" || parsedHeader.kid !== kid) return null;
  if (
    !verify(
      null,
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    )
  ) {
    return null;
  }

  const claims = readJobTokenClaims(token);
  if (!claims) return null;
  const now = Math.floor(Date.now() / 1000);
  // `iss` is not compared: only this instance's key verifies, and its origin
  // differs between the processes of one instance (a test, a CLI node).
  if (
    claims.aud !== AUDIENCE ||
    claims.space_id !== spaceId ||
    typeof claims.exp !== "number" ||
    claims.exp <= now
  ) {
    return null;
  }
  return claims;
}

/**
 * Verify a job token minted by {@link createJobToken} for `spaceId`. A verified
 * token's attribution becomes the current request's, for the audit entries it writes.
 */
export function parseJobToken(token: string, spaceId: string): ParsedJobToken | null {
  const claims = verifiedClaims(token, spaceId);
  if (!claims) return null;
  noteRequestAttribution(claims.attribution);
  return { userId: claims.user_id ?? null, attribution: claims.attribution };
}
