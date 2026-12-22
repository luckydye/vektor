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

const JOB_TOKEN_TTL_SECONDS = 24 * 60 * 60;

const AUDIENCE = "vektor-api";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

interface JobTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  space_id: string;
  user_id?: string;
  /** Whose connected accounts the token may use, when that is not the acting user. */
  accounts_of?: string;
  attribution: Attribution;
}

type ParsedJobToken = {
  userId: string | null;
  accountsOf: string | null;
  attribution: Attribution;
};

type SigningKey = { privateKey: KeyObject; publicKey: KeyObject; kid: string };

let signingKey: { secret: string; key: SigningKey } | undefined;

function currentSigningKey(): SigningKey {
  const secret = config().AUTH_SECRET?.trim();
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

function jobTokenIssuer(): string {
  return config().SITE_URL?.trim().replace(/\/$/, "") || getLocalOrigin();
}

export function jobTokenJwks(): { keys: Record<string, unknown>[] } {
  const { publicKey, kid } = currentSigningKey();
  return {
    keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "EdDSA", use: "sig" }],
  };
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function createJobToken(
  spaceId: string,
  userId: string | null,
  attribution: Attribution,
  options: { accountsOf?: string } = {},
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
    ...(options.accountsOf ? { accounts_of: options.accountsOf } : {}),
    attribution,
  };
  const input = `${encodeSegment({ alg: "EdDSA", typ: "JWT", kid })}.${encodeSegment(claims)}`;
  const signature = sign(null, Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${signature}`;
}

export function readJobTokenClaims(token: string): JobTokenClaims | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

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

export function parseJobToken(token: string, spaceId: string): ParsedJobToken | null {
  const claims = verifiedClaims(token, spaceId);
  if (!claims) return null;
  noteRequestAttribution(claims.attribution);
  return {
    userId: claims.user_id ?? null,
    accountsOf: claims.accounts_of ?? claims.user_id ?? null,
    attribution: claims.attribution,
  };
}
