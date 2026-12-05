/**
 * Headless auth: with `VEKTOR_AUTH_ISSUER` set, this instance keeps no accounts,
 * passwords or sessions of its own. People sign in at the OIDC issuer, and a
 * request is authenticated by what the issuer vouches for:
 *
 *  - a browser carries a sealed session cookie holding the issuer's verdict (the
 *    verified id token's subject, until that token's `exp`) and its refresh
 *    token. Past `exp` the issuer is asked again, so a user it disabled is
 *    signed out within one token lifetime;
 *  - an API client sends the issuer's JWT access token as `Bearer`, verified
 *    against the issuer's published keys on every request.
 *
 * The `user` table stays, as a profile cache filled from the issuer's claims:
 * names and emails for member lists and mentions, and the groups every ACL
 * decision — background work included — resolves against.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Session, User } from "better-auth";
import { symmetricDecodeJWT, symmetricEncodeJWT } from "better-auth/crypto";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { eq } from "drizzle-orm";
import { CredentialRejectedError } from "#acl/errors.ts";
import { NO_GROUPS, sanitizeOAuthGroups } from "#acl/oauthGroups.ts";
import { config, isHttpsSite } from "#config";
import { getAuthDb } from "#db/client/db.ts";
import { one } from "#db/client/query.ts";
import { user } from "#db/schema/auth.ts";
import type { Platform } from "#platform/platform.ts";

const SESSION_COOKIE = "vektor.oidc_session";
const FLOW_COOKIE = "vektor.oidc_flow";
/** How long a browser keeps its session cookie; the refresh token decides whether it still works. */
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
/** How long a sign-in may take at the issuer. */
const FLOW_MAX_AGE_SECONDS = 10 * 60;
const DEFAULT_SCOPES = "openid profile email offline_access";
const DEFAULT_GROUPS_CLAIM = "groups";
/** Where a sign-in starts; `/login` sends browsers here. */
export const SIGN_IN_PATH = "/api/auth/oidc/sign-in";
/** Where the issuer sends a browser back to, under this instance's origin. */
export const CALLBACK_PATH = "/api/auth/oidc/callback";

/** jose codes for a token that is not acceptable, as opposed to keys that could not be read. */
const REJECTED_TOKEN_CODES = new Set([
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
]);

interface IssuerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

interface TokenResponse {
  id_token?: string;
  refresh_token?: string;
}

/** What the session cookie holds, sealed with `AUTH_SECRET`. */
interface SealedSession {
  sid: string;
  sub: string;
  /** Epoch seconds until which the issuer's verdict holds: its id token's `exp`. */
  validUntil: number;
  refreshToken?: string;
  createdAt: number;
}

/** A sign-in in progress at the issuer, sealed into its own short-lived cookie. */
interface SignInFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  callbackURL: string;
}

type CachedUser = typeof user.$inferSelect;

export interface HeadlessIdentity {
  user: User | null;
  session: Session | null;
  /** A cookie the response must carry: a refreshed session, or a cleared one. */
  setCookie?: string;
  /** The `Authorization` header was the user's own credential, not a space access token. */
  bearer?: boolean;
}

function settings() {
  const appConfig = config();
  const clientId = appConfig.AUTH_CLIENT_ID?.trim();
  const secret = appConfig.AUTH_SECRET?.trim();
  const siteUrl = appConfig.SITE_URL?.trim().replace(/\/$/, "");
  if (!clientId || !secret || !siteUrl) {
    throw new Error(
      "Headless auth needs VEKTOR_AUTH_CLIENT_ID, AUTH_SECRET and VEKTOR_SITE_URL",
    );
  }
  return {
    issuer: (appConfig.AUTH_ISSUER as string).trim(),
    clientId,
    clientSecret: appConfig.AUTH_CLIENT_SECRET?.trim() || undefined,
    audience: appConfig.AUTH_AUDIENCE?.trim() || clientId,
    scopes: appConfig.AUTH_SCOPES?.trim() || DEFAULT_SCOPES,
    groupsClaim: appConfig.AUTH_GROUPS_CLAIM?.trim() || DEFAULT_GROUPS_CLAIM,
    secret,
    siteUrl,
  };
}

let metadata: Promise<IssuerMetadata> | undefined;

/** The issuer's discovery document, read once and kept for the life of the process. */
function issuerMetadata(): Promise<IssuerMetadata> {
  metadata ??= (async () => {
    const { issuer } = settings();
    const url = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) {
      throw new Error(`OIDC discovery at ${url} answered ${response.status}`);
    }
    const document = (await response.json()) as IssuerMetadata;
    // A discovery document naming another issuer would have every token
    // verified against an authority nobody configured.
    if (document.issuer !== issuer) {
      throw new Error(
        `OIDC discovery at ${url} names issuer "${document.issuer}", not "${issuer}"`,
      );
    }
    return document;
  })();
  // A failed read is not kept: the next request asks again.
  metadata.catch(() => {
    metadata = undefined;
  });
  return metadata;
}

/**
 * Verify a JWT the issuer signed for `audience`. Null when the token itself is
 * unacceptable; an issuer whose keys cannot be read throws.
 */
async function verifyIssuerToken(
  token: string,
  audience: string,
): Promise<Record<string, unknown> | null> {
  const meta = await issuerMetadata();
  try {
    return await verifyJwsAccessToken(token, {
      jwksFetch: meta.jwks_uri,
      verifyOptions: { issuer: meta.issuer, audience, requiredClaims: ["sub", "exp"] },
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && REJECTED_TOKEN_CODES.has(code)) return null;
    throw error;
  }
}

function claimString(claims: Record<string, unknown>, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Write what the issuer says about a person into the profile cache, and return
 * the row. Claims an access token leaves out (most leave out the profile)
 * change nothing; a person the cache has never seen needs an email to be stored.
 */
async function cacheUser(
  platform: Platform,
  claims: Record<string, unknown>,
): Promise<CachedUser> {
  const sub = claimString(claims, "sub");
  if (!sub) throw new Error("The issuer's token carries no subject");
  const db = getAuthDb(platform);
  const existing = await one(db.select().from(user).where(eq(user.id, sub)));

  const email = claimString(claims, "email");
  const groups = sanitizeOAuthGroups(claims[settings().groupsClaim]);
  const now = new Date();

  if (!existing) {
    if (!email) {
      throw new CredentialRejectedError(
        "The issuer's token carries no email claim; sign in through the browser first, or add the email scope",
      );
    }
    const row: CachedUser = {
      id: sub,
      email,
      name:
        claimString(claims, "name") ?? claimString(claims, "preferred_username") ?? email,
      emailVerified: claims.email_verified === true,
      image: claimString(claims, "picture") ?? null,
      groups: groups ?? NO_GROUPS,
      createdAt: now,
      updatedAt: now,
    };
    await db.insert(user).values(row);
    return row;
  }

  const next: CachedUser = {
    ...existing,
    ...(email ? { email, emailVerified: claims.email_verified === true } : {}),
    name:
      claimString(claims, "name") ??
      claimString(claims, "preferred_username") ??
      existing.name,
    image: claimString(claims, "picture") ?? existing.image,
    groups: groups ?? existing.groups,
  };
  const changed =
    next.email !== existing.email ||
    next.emailVerified !== existing.emailVerified ||
    next.name !== existing.name ||
    next.image !== existing.image ||
    next.groups !== existing.groups;
  if (!changed) return existing;
  const updated = { ...next, updatedAt: now };
  await db.update(user).set(updated).where(eq(user.id, sub));
  return updated;
}

/**
 * Ask the token endpoint. Null when the issuer refuses the grant — the code or
 * refresh token is spent or revoked; any other failure throws.
 */
async function tokenRequest(
  params: Record<string, string>,
): Promise<TokenResponse | null> {
  const meta = await issuerMetadata();
  const { clientId, clientSecret } = settings();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
  };
  const body = new URLSearchParams(params);
  if (clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(
      `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
    ).toString("base64")}`;
  } else {
    body.set("client_id", clientId);
  }

  const response = await fetch(meta.token_endpoint, { method: "POST", headers, body });
  const json = (await response.json()) as TokenResponse & { error?: string };
  if (response.status === 400 && json.error === "invalid_grant") return null;
  if (!response.ok) {
    throw new Error(
      `The issuer's token endpoint answered ${response.status}: ${json.error ?? "no error code"}`,
    );
  }
  return json;
}

/** The session a token response establishes, from its verified id token. */
async function sessionFromTokens(
  platform: Platform,
  tokens: TokenResponse,
  base: { sid: string; createdAt: number; refreshToken?: string; nonce?: string },
): Promise<{ sealed: SealedSession; user: CachedUser } | null> {
  if (!tokens.id_token) {
    throw new Error(
      "The issuer returned no id token; VEKTOR_AUTH_SCOPES must include openid",
    );
  }
  const claims = await verifyIssuerToken(tokens.id_token, settings().clientId);
  if (!claims) return null;
  if (base.nonce !== undefined && claims.nonce !== base.nonce) return null;
  const cached = await cacheUser(platform, claims);
  return {
    sealed: {
      sid: base.sid,
      sub: cached.id,
      validUntil: claims.exp as number,
      // An issuer that does not rotate refresh tokens leaves the one it gave.
      refreshToken: tokens.refresh_token ?? base.refreshToken,
      createdAt: base.createdAt,
    },
    user: cached,
  };
}

/**
 * Refreshes in flight or recently done, by the refresh token they spent. Parallel
 * requests carrying one cookie, and a request whose cookie predates the refresh
 * that rotated it, share the one result instead of spending a refresh token
 * twice — which an issuer detecting reuse answers by revoking the session.
 * Kept until the refreshed verdict itself expires. Per process: replicas behind
 * a load balancer need sticky sessions, or an issuer that does not rotate.
 */
const refreshes = new Map<
  string,
  { result: Promise<{ sealed: SealedSession; user: CachedUser } | null>; until: number }
>();

function refreshSession(
  platform: Platform,
  session: SealedSession & { refreshToken: string },
): Promise<{ sealed: SealedSession; user: CachedUser } | null> {
  const now = Date.now();
  const known = refreshes.get(session.refreshToken);
  if (known && known.until > now) return known.result;

  for (const [token, entry] of refreshes) {
    if (entry.until <= now) refreshes.delete(token);
  }

  const result = tokenRequest({
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
  }).then((tokens) =>
    tokens
      ? sessionFromTokens(platform, tokens, {
          sid: session.sid,
          createdAt: session.createdAt,
          refreshToken: session.refreshToken,
        })
      : null,
  );
  // Until the outcome is known, long enough for any request racing this one.
  const entry = { result, until: now + 60_000 };
  refreshes.set(session.refreshToken, entry);
  result.then(
    (outcome) => {
      if (outcome) entry.until = outcome.sealed.validUntil * 1000;
    },
    () => refreshes.delete(session.refreshToken),
  );
  return result;
}

function readCookie(header: string | null, name: string): string | undefined {
  return header
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function cookie(name: string, value: string, maxAge: number): string {
  return [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(isHttpsSite() ? ["Secure"] : []),
  ].join("; ");
}

async function sessionCookie(sealed: SealedSession): Promise<string> {
  const value = await symmetricEncodeJWT(
    { ...sealed },
    settings().secret,
    SESSION_COOKIE,
    SESSION_COOKIE_MAX_AGE_SECONDS,
  );
  return cookie(SESSION_COOKIE, value, SESSION_COOKIE_MAX_AGE_SECONDS);
}

function clearedCookie(name: string): string {
  return cookie(name, "", 0);
}

function toLocals(sealed: SealedSession, cached: CachedUser): HeadlessIdentity {
  return {
    user: cached,
    session: {
      id: sealed.sid,
      userId: cached.id,
      token: sealed.sid,
      expiresAt: new Date(sealed.validUntil * 1000),
      createdAt: new Date(sealed.createdAt * 1000),
      updatedAt: new Date(sealed.createdAt * 1000),
      ipAddress: null,
      userAgent: null,
    },
  };
}

const ANONYMOUS: HeadlessIdentity = { user: null, session: null };

/** Who a request is, per the issuer: its bearer access token, or its session cookie. */
export async function resolveHeadlessIdentity(
  platform: Platform,
  headers: Headers,
): Promise<HeadlessIdentity> {
  const authorization = headers.get("authorization");
  // `at_` tokens are this instance's own space access tokens, which the guards
  // authenticate; anything else sent as a bearer is the issuer's.
  if (authorization?.startsWith("Bearer ") && !authorization.startsWith("Bearer at_")) {
    const claims = await verifyIssuerToken(authorization.slice(7), settings().audience);
    // Left in place, the header is refused by the guards as a credential.
    if (!claims) return ANONYMOUS;
    const cached = await cacheUser(platform, claims);
    const exp = claims.exp as number;
    const iat = typeof claims.iat === "number" ? claims.iat : exp;
    return {
      ...toLocals(
        {
          sid: claimString(claims, "jti") ?? cached.id,
          sub: cached.id,
          validUntil: exp,
          createdAt: iat,
        },
        cached,
      ),
      bearer: true,
    };
  }

  const value = readCookie(headers.get("cookie"), SESSION_COOKIE);
  if (!value) return ANONYMOUS;
  const sealed = await symmetricDecodeJWT<SealedSession>(
    value,
    settings().secret,
    SESSION_COOKIE,
  );
  if (!sealed) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };

  if (sealed.validUntil * 1000 > Date.now()) {
    const cached = await one(
      getAuthDb(platform).select().from(user).where(eq(user.id, sealed.sub)),
    );
    if (!cached) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
    return toLocals(sealed, cached);
  }

  if (!sealed.refreshToken) {
    return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
  }
  const refreshed = await refreshSession(platform, {
    ...sealed,
    refreshToken: sealed.refreshToken,
  });
  if (!refreshed) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
  return {
    ...toLocals(refreshed.sealed, refreshed.user),
    setCookie: await sessionCookie(refreshed.sealed),
  };
}

function base64url(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

/**
 * Start a sign-in: where to send the browser at the issuer, and the cookie that
 * remembers the attempt until it comes back.
 */
export async function beginSignIn(
  callbackURL: string,
): Promise<{ location: string; setCookie: string }> {
  const meta = await issuerMetadata();
  const { clientId, scopes, siteUrl, secret } = settings();
  const flow: SignInFlow = {
    state: base64url(24),
    nonce: base64url(24),
    codeVerifier: base64url(48),
    callbackURL,
  };

  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", `${siteUrl}${CALLBACK_PATH}`);
  url.searchParams.set("scope", scopes);
  url.searchParams.set("state", flow.state);
  url.searchParams.set("nonce", flow.nonce);
  url.searchParams.set(
    "code_challenge",
    createHash("sha256").update(flow.codeVerifier).digest("base64url"),
  );
  url.searchParams.set("code_challenge_method", "S256");

  const sealed = await symmetricEncodeJWT(
    { ...flow },
    secret,
    FLOW_COOKIE,
    FLOW_MAX_AGE_SECONDS,
  );
  return {
    location: url.toString(),
    setCookie: cookie(FLOW_COOKIE, sealed, FLOW_MAX_AGE_SECONDS),
  };
}

/**
 * Finish a sign-in the issuer sent back with `code`. Null when the attempt is
 * not one this browser started, or the issuer will not honour it.
 */
export async function completeSignIn(
  platform: Platform,
  headers: Headers,
  params: { code: string; state: string },
): Promise<{ callbackURL: string; setCookies: string[] } | null> {
  const value = readCookie(headers.get("cookie"), FLOW_COOKIE);
  if (!value) return null;
  const { secret, siteUrl } = settings();
  const flow = await symmetricDecodeJWT<SignInFlow>(value, secret, FLOW_COOKIE);
  if (!flow || flow.state !== params.state) return null;

  const tokens = await tokenRequest({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: `${siteUrl}${CALLBACK_PATH}`,
    code_verifier: flow.codeVerifier,
  });
  if (!tokens) return null;

  const established = await sessionFromTokens(platform, tokens, {
    sid: randomUUID(),
    createdAt: Math.floor(Date.now() / 1000),
    nonce: flow.nonce,
  });
  if (!established) return null;
  return {
    callbackURL: flow.callbackURL,
    setCookies: [await sessionCookie(established.sealed), clearedCookie(FLOW_COOKIE)],
  };
}

/**
 * End the session here, and where the browser goes to end it at the issuer —
 * which would otherwise sign it straight back in. No URL when the issuer
 * publishes no logout endpoint.
 */
export async function signOut(): Promise<{ url?: string; setCookie: string }> {
  const meta = await issuerMetadata();
  const setCookie = clearedCookie(SESSION_COOKIE);
  if (!meta.end_session_endpoint) return { setCookie };
  const { clientId, siteUrl } = settings();
  const url = new URL(meta.end_session_endpoint);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("post_logout_redirect_uri", `${siteUrl}/`);
  return { url: url.toString(), setCookie };
}
