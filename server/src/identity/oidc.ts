import { createHash, randomBytes, randomUUID } from "node:crypto";
import { symmetricDecodeJWT, symmetricEncodeJWT } from "better-auth/crypto";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { eq } from "drizzle-orm";
import { NO_GROUPS, sanitizeOAuthGroups } from "./groups.ts";
import { user } from "./schema.ts";
import type {
  IdentityConfig,
  IdentityDeps,
  IdentityProvider,
  RequestIdentity,
} from "./types.ts";

const SESSION_COOKIE = "vektor.oidc_session";
const FLOW_COOKIE = "vektor.oidc_flow";
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const FLOW_MAX_AGE_SECONDS = 10 * 60;
const DEFAULT_SCOPES = "openid profile email offline_access";
const DEFAULT_GROUPS_CLAIM = "groups";
const SIGN_IN_PATH = "/api/auth/oidc/sign-in";
const CALLBACK_PATH = "/api/auth/oidc/callback";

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

interface SealedSession {
  sid: string;
  sub: string;
  validUntil: number;
  refreshToken?: string;
  createdAt: number;
}

interface SignInFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  callbackURL: string;
}

type CachedUser = typeof user.$inferSelect;

function readSettings(config: IdentityConfig) {
  const clientId = config.AUTH_CLIENT_ID?.trim();
  const secret = config.AUTH_SECRET?.trim();
  const siteUrl = config.SITE_URL?.trim().replace(/\/$/, "");
  if (!clientId || !secret || !siteUrl) {
    throw new Error(
      "Headless auth needs VEKTOR_AUTH_CLIENT_ID, AUTH_SECRET and VEKTOR_SITE_URL",
    );
  }
  return {
    issuer: (config.AUTH_ISSUER as string).trim(),
    clientId,
    clientSecret: config.AUTH_CLIENT_SECRET?.trim() || undefined,
    audience: config.AUTH_AUDIENCE?.trim() || clientId,
    scopes: config.AUTH_SCOPES?.trim() || DEFAULT_SCOPES,
    groupsClaim: config.AUTH_GROUPS_CLAIM?.trim() || DEFAULT_GROUPS_CLAIM,
    secret,
    siteUrl,
    secureCookies: siteUrl.startsWith("https://"),
  };
}

function claimString(claims: Record<string, unknown>, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value ? value : undefined;
}

function readCookie(header: string | null, name: string): string | undefined {
  return header
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function toLocals(sealed: SealedSession, cached: CachedUser): RequestIdentity {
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

const ANONYMOUS: RequestIdentity = { user: null, session: null };

function base64url(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

function redirect(location: string, setCookies: string[]): Response {
  const headers = new Headers({ Location: location });
  for (const value of setCookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

function refuse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function sameOriginPath(raw: string | null, base: URL): string {
  if (!raw) return "/";
  const target = new URL(raw, base);
  return target.origin === base.origin ? target.pathname + target.search : "/";
}

/** Signs people in at an outside OIDC issuer; accounts here are a copy of its claims. */
export function createOidcProvider({
  db,
  config,
  logger,
  onGroupsChanged,
}: IdentityDeps): IdentityProvider {
  const settings = readSettings(config);

  function cookie(name: string, value: string, maxAge: number): string {
    return [
      `${name}=${value}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAge}`,
      ...(settings.secureCookies ? ["Secure"] : []),
    ].join("; ");
  }

  function clearedCookie(name: string): string {
    return cookie(name, "", 0);
  }

  let metadata: Promise<IssuerMetadata> | undefined;

  function issuerMetadata(): Promise<IssuerMetadata> {
    metadata ??= (async () => {
      const { issuer } = settings;
      const url = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
      const response = await fetch(url, { headers: { Accept: "application/json" } });
      if (!response.ok) {
        throw new Error(`OIDC discovery at ${url} answered ${response.status}`);
      }
      const document = (await response.json()) as IssuerMetadata;
      if (document.issuer !== issuer) {
        throw new Error(
          `OIDC discovery at ${url} names issuer "${document.issuer}", not "${issuer}"`,
        );
      }
      return document;
    })();
    metadata.catch(() => {
      metadata = undefined;
    });
    return metadata;
  }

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

  async function cacheUser(claims: Record<string, unknown>): Promise<CachedUser | null> {
    const sub = claimString(claims, "sub");
    if (!sub) throw new Error("The issuer's token carries no subject");
    const [existing] = await db().select().from(user).where(eq(user.id, sub));

    const email = claimString(claims, "email");
    const groups = sanitizeOAuthGroups(claims[settings.groupsClaim]);
    const now = new Date();

    if (!existing) {
      if (!email) {
        logger.warn(
          "The issuer's token carries no email claim; sign in through the browser first, or add the email scope",
          { userId: sub },
        );
        return null;
      }
      const row: CachedUser = {
        id: sub,
        email,
        name:
          claimString(claims, "name") ??
          claimString(claims, "preferred_username") ??
          email,
        emailVerified: claims.email_verified === true,
        image: claimString(claims, "picture") ?? null,
        groups: groups ?? NO_GROUPS,
        createdAt: now,
        updatedAt: now,
      };
      await db().insert(user).values(row);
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
    await db().update(user).set(updated).where(eq(user.id, sub));
    if (next.groups !== existing.groups) onGroupsChanged(sub);
    return updated;
  }

  async function tokenRequest(
    params: Record<string, string>,
  ): Promise<TokenResponse | null> {
    const meta = await issuerMetadata();
    const { clientId, clientSecret } = settings;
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

  async function sessionFromTokens(
    tokens: TokenResponse,
    base: { sid: string; createdAt: number; refreshToken?: string; nonce?: string },
  ): Promise<{ sealed: SealedSession; user: CachedUser } | null> {
    if (!tokens.id_token) {
      throw new Error(
        "The issuer returned no id token; VEKTOR_AUTH_SCOPES must include openid",
      );
    }
    const claims = await verifyIssuerToken(tokens.id_token, settings.clientId);
    if (!claims) return null;
    if (base.nonce !== undefined && claims.nonce !== base.nonce) return null;
    const cached = await cacheUser(claims);
    if (!cached) return null;
    return {
      sealed: {
        sid: base.sid,
        sub: cached.id,
        validUntil: claims.exp as number,
        refreshToken: tokens.refresh_token ?? base.refreshToken,
        createdAt: base.createdAt,
      },
      user: cached,
    };
  }

  const refreshes = new Map<
    string,
    { result: Promise<{ sealed: SealedSession; user: CachedUser } | null>; until: number }
  >();

  function refreshSession(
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
        ? sessionFromTokens(tokens, {
            sid: session.sid,
            createdAt: session.createdAt,
            refreshToken: session.refreshToken,
          })
        : null,
    );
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

  async function sessionCookie(sealed: SealedSession): Promise<string> {
    const value = await symmetricEncodeJWT(
      { ...sealed },
      settings.secret,
      SESSION_COOKIE,
      SESSION_COOKIE_MAX_AGE_SECONDS,
    );
    return cookie(SESSION_COOKIE, value, SESSION_COOKIE_MAX_AGE_SECONDS);
  }

  async function resolve(headers: Headers): Promise<RequestIdentity> {
    const authorization = headers.get("authorization");
    if (authorization?.startsWith("Bearer ") && !authorization.startsWith("Bearer at_")) {
      const claims = await verifyIssuerToken(authorization.slice(7), settings.audience);
      if (!claims) return ANONYMOUS;
      const cached = await cacheUser(claims);
      if (!cached) return ANONYMOUS;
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
      settings.secret,
      SESSION_COOKIE,
    );
    if (!sealed) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };

    if (sealed.validUntil * 1000 > Date.now()) {
      const [cached] = await db().select().from(user).where(eq(user.id, sealed.sub));
      if (!cached) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
      return toLocals(sealed, cached);
    }

    if (!sealed.refreshToken) {
      return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
    }
    const refreshed = await refreshSession({
      ...sealed,
      refreshToken: sealed.refreshToken,
    });
    if (!refreshed) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
    return {
      ...toLocals(refreshed.sealed, refreshed.user),
      setCookie: await sessionCookie(refreshed.sealed),
    };
  }

  async function beginSignIn(
    callbackURL: string,
  ): Promise<{ location: string; setCookie: string }> {
    const meta = await issuerMetadata();
    const { clientId, scopes, siteUrl, secret } = settings;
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

  async function completeSignIn(
    headers: Headers,
    params: { code: string; state: string },
  ): Promise<{ callbackURL: string; setCookies: string[] } | null> {
    const value = readCookie(headers.get("cookie"), FLOW_COOKIE);
    if (!value) return null;
    const { secret, siteUrl } = settings;
    const flow = await symmetricDecodeJWT<SignInFlow>(value, secret, FLOW_COOKIE);
    if (!flow || flow.state !== params.state) return null;

    const tokens = await tokenRequest({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: `${siteUrl}${CALLBACK_PATH}`,
      code_verifier: flow.codeVerifier,
    });
    if (!tokens) return null;

    const established = await sessionFromTokens(tokens, {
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

  async function signOut(): Promise<{ url?: string; setCookie: string }> {
    const meta = await issuerMetadata();
    const setCookie = clearedCookie(SESSION_COOKIE);
    if (!meta.end_session_endpoint) return { setCookie };
    const { clientId, siteUrl } = settings;
    const url = new URL(meta.end_session_endpoint);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("post_logout_redirect_uri", `${siteUrl}/`);
    return { url: url.toString(), setCookie };
  }

  async function handle(request: Request, current: RequestIdentity): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;

    if (route === `GET ${SIGN_IN_PATH}`) {
      const started = await beginSignIn(
        sameOriginPath(url.searchParams.get("callbackURL"), url),
      );
      return redirect(started.location, [started.setCookie]);
    }

    if (route === `GET ${CALLBACK_PATH}`) {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state) {
        const reason =
          url.searchParams.get("error_description") ?? url.searchParams.get("error");
        return refuse(400, `Sign-in failed${reason ? `: ${reason}` : ""}`);
      }
      const signedIn = await completeSignIn(request.headers, { code, state });
      if (!signedIn) return refuse(400, "Sign-in failed: start again from /login");
      return redirect(signedIn.callbackURL, signedIn.setCookies);
    }

    if (route === "GET /api/auth/get-session") {
      const { user, session } = current;
      return Response.json(user && session ? { user, session } : null);
    }

    if (route === "POST /api/auth/sign-out") {
      const ended = await signOut();
      return Response.json(
        { success: true, ...(ended.url ? { url: ended.url } : {}) },
        { headers: { "Set-Cookie": ended.setCookie } },
      );
    }

    return refuse(404, "Auth endpoint not found");
  }

  return {
    prepare: async () => {},
    resolve,
    handle,
    signInPath: (callbackURL) =>
      `${SIGN_IN_PATH}?callbackURL=${encodeURIComponent(callbackURL)}`,
    refreshGroups: async () => {},
  };
}
