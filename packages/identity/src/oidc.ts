import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  constantTimeEqual,
  symmetricDecodeJWT,
  symmetricEncodeJWT,
} from "better-auth/crypto";
import { eq, lt } from "drizzle-orm";
import {
  ANONYMOUS,
  accountFromClaims,
  identityFromClaims,
  type StoredAccount,
  signedIn,
} from "./accounts.ts";
import { readCookie } from "./cookies.ts";
import {
  CODE,
  HANDOFF_TTL_MS,
  HEX_64,
  handoffCode,
  handoffIdentifier,
  handoffLink,
  sha256Hex,
} from "./desktopAuth.ts";
import { user, verification } from "./schema.ts";
import { verifyToken } from "./tokens.ts";
import type {
  CreateProvider,
  IdentityProvider,
  OidcConfig,
  ProviderDeps,
  RequestIdentity,
} from "./types.ts";
import { createUserDirectory } from "./users.ts";

const SESSION_COOKIE = "vektor.oidc_session";
const FLOW_COOKIE = "vektor.oidc_flow";
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const FLOW_MAX_AGE_SECONDS = 10 * 60;
const DEFAULT_SCOPES = "openid profile email offline_access";
const DEFAULT_GROUPS_CLAIM = "groups";
const SIGN_IN_PATH = "/api/auth/oidc/sign-in";
const CALLBACK_PATH = "/api/auth/oidc/callback";
const HANDOFF_START_PATH = "/api/auth/desktop-handoff/start";
const HANDOFF_COMPLETE_PATH = "/api/auth/desktop-handoff/complete";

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
  /** Set when the session is for the app that made this challenge, not for this browser. */
  appChallenge?: string;
}

function readSettings(config: OidcConfig) {
  const clientId = config.AUTH_CLIENT_ID?.trim();
  const secret = config.AUTH_SECRET?.trim();
  const siteUrl = config.SITE_URL?.trim().replace(/\/$/, "");
  if (!clientId || !secret || !siteUrl) {
    throw new Error(
      "Headless auth needs VEKTOR_AUTH_CLIENT_ID, AUTH_SECRET and VEKTOR_SITE_URL",
    );
  }
  return {
    issuer: config.AUTH_ISSUER.trim(),
    clientId,
    clientSecret: config.AUTH_CLIENT_SECRET?.trim() || undefined,
    audience: config.AUTH_AUDIENCE?.trim() || clientId,
    scopes: config.AUTH_SCOPES?.trim() || DEFAULT_SCOPES,
    groupsClaim: config.AUTH_GROUPS_CLAIM?.trim() || DEFAULT_GROUPS_CLAIM,
    linkByEmail: config.AUTH_LINK_BY_EMAIL === "1",
    secret,
    siteUrl,
    secureCookies: siteUrl.startsWith("https://"),
    sessionDomain: config.SESSION_DOMAIN?.trim() || undefined,
  };
}

function signedInWith(sealed: SealedSession, account: StoredAccount): RequestIdentity {
  const { sid: id, createdAt, validUntil: expiresAt } = sealed;
  return signedIn(account, { id, createdAt, expiresAt });
}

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

function callbackOnSite(raw: string | null, base: URL, domain?: string): string {
  if (!raw) return "/";
  let target: URL;
  try {
    target = new URL(raw, base);
  } catch {
    return "/";
  }
  if (target.origin === base.origin) {
    if (target.pathname.startsWith("//") || target.pathname.startsWith("/\\")) {
      return "/";
    }
    return target.pathname + target.search;
  }
  const isSubdomain =
    !!domain &&
    target.hostname.endsWith(`.${domain}`) &&
    target.protocol === base.protocol &&
    target.port === base.port;
  return isSubdomain ? target.href : "/";
}

/** Signs people in at an outside OIDC issuer; accounts here are a copy of its claims. */
export function oidc(config: OidcConfig): CreateProvider {
  const settings = readSettings(config);
  return (deps) => createOidcProvider(settings, deps);
}

function createOidcProvider(
  settings: ReturnType<typeof readSettings>,
  deps: ProviderDeps,
): IdentityProvider {
  const { db } = deps;

  function cookie(name: string, value: string, maxAge: number): string {
    return [
      `${name}=${value}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAge}`,
      ...(settings.sessionDomain && name === SESSION_COOKIE
        ? [`Domain=${settings.sessionDomain}`]
        : []),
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

  async function verifyIssuerToken(token: string, audience: string) {
    const { issuer, jwks_uri } = await issuerMetadata();
    return verifyToken(token, { issuer, audience, keysUrl: jwks_uri });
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
  ): Promise<{ sealed: SealedSession; user: StoredAccount } | null> {
    if (!tokens.id_token) {
      throw new Error(
        "The issuer returned no id token; VEKTOR_AUTH_SCOPES must include openid",
      );
    }
    const claims = await verifyIssuerToken(tokens.id_token, settings.clientId);
    if (!claims) return null;
    if (base.nonce !== undefined && claims.nonce !== base.nonce) return null;
    const cached = await accountFromClaims(deps, claims, settings);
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
    {
      result: Promise<{ sealed: SealedSession; user: StoredAccount } | null>;
      until: number;
    }
  >();

  function refreshSession(
    session: SealedSession & { refreshToken: string },
  ): Promise<{ sealed: SealedSession; user: StoredAccount } | null> {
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
      const identity = await identityFromClaims(deps, claims, settings);
      return { ...identity, bearer: identity.user !== null };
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
      const [cached] = await db()
        .select()
        .from(user)
        .where(eq(user.id, sealed.sub))
        .$withCache();
      if (!cached) return { ...ANONYMOUS, setCookie: clearedCookie(SESSION_COOKIE) };
      return signedInWith(sealed, cached);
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
      ...signedInWith(refreshed.sealed, refreshed.user),
      setCookie: await sessionCookie(refreshed.sealed),
    };
  }

  async function beginSignIn(
    callbackURL: string,
    appChallenge?: string,
  ): Promise<{ location: string; setCookie: string }> {
    const meta = await issuerMetadata();
    const { clientId, scopes, siteUrl, secret } = settings;
    const flow: SignInFlow = {
      state: base64url(24),
      nonce: base64url(24),
      codeVerifier: base64url(48),
      callbackURL,
      appChallenge,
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
    const cookieForSession = await sessionCookie(established.sealed);
    if (flow.appChallenge) {
      const code = await keepForApp(flow.appChallenge, cookieForSession);
      return { callbackURL: handoffLink(code), setCookies: [clearedCookie(FLOW_COOKIE)] };
    }
    return {
      callbackURL: flow.callbackURL,
      setCookies: [cookieForSession, clearedCookie(FLOW_COOKIE)],
    };
  }

  async function keepForApp(challenge: string, setCookie: string): Promise<string> {
    const code = handoffCode();
    const now = new Date();
    await db().delete(verification).where(lt(verification.expiresAt, now));
    await db()
      .insert(verification)
      .values({
        id: randomUUID(),
        identifier: handoffIdentifier(code),
        value: JSON.stringify({ challenge, setCookie }),
        expiresAt: new Date(now.getTime() + HANDOFF_TTL_MS),
        createdAt: now,
        updatedAt: now,
      });
    return code;
  }

  /** The app has its own sign-in at the issuer: sharing the browser's refresh token breaks both where the issuer rotates them. */
  async function startHandoff(request: Request): Promise<Response> {
    const { challenge } = (await request.json()) as { challenge?: unknown };
    if (typeof challenge !== "string" || !HEX_64.test(challenge)) {
      return refuse(400, "Invalid challenge");
    }
    const started = await beginSignIn("/", challenge);
    return Response.json(
      { url: started.location },
      { headers: { "Set-Cookie": started.setCookie } },
    );
  }

  async function completeHandoff(params: URLSearchParams): Promise<Response> {
    const code = params.get("code");
    const verifier = params.get("verifier");
    if (!code || !CODE.test(code) || !verifier || !HEX_64.test(verifier)) {
      return refuse(400, "Invalid sign-in link");
    }
    const [stored] = await db()
      .delete(verification)
      .where(eq(verification.identifier, handoffIdentifier(code)))
      .returning();
    if (!stored || stored.expiresAt < new Date()) {
      return refuse(401, "Sign-in link expired");
    }
    const { challenge, setCookie } = JSON.parse(stored.value) as {
      challenge: string;
      setCookie: string;
    };
    if (!constantTimeEqual(await sha256Hex(verifier), challenge)) {
      return refuse(401, "Invalid sign-in link");
    }
    return redirect("/", [setCookie]);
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
        callbackOnSite(url.searchParams.get("callbackURL"), url, settings.sessionDomain),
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

    if (route === `POST ${HANDOFF_START_PATH}`) {
      if (!current.session) return refuse(401, "Not signed in");
      return startHandoff(request);
    }

    if (route === `GET ${HANDOFF_COMPLETE_PATH}`) {
      return completeHandoff(url.searchParams);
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

  const users = createUserDirectory(db);

  return {
    prepare: async () => {},
    resolve,
    handle,
    signInPath: (callbackURL) =>
      `${SIGN_IN_PATH}?callbackURL=${encodeURIComponent(callbackURL)}`,
    refreshGroups: async () => {},
    async updateProfile(userId, patch) {
      const updated = await users.update(userId, patch);
      return updated ? { user: updated } : null;
    },
  };
}
