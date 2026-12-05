let _publicEnvVars: Record<string, string> | undefined;

const publicEnvVars = (): Record<string, string> => {
  if (_publicEnvVars) {
    return _publicEnvVars;
  }

  if (typeof document === "undefined") {
    return {};
  }

  const script = document.getElementById("env") as HTMLScriptElement | null;
  if (!script) throw new Error('Missing runtime env script element "env"');

  try {
    _publicEnvVars = JSON.parse(script.textContent || "");
  } catch (error) {
    throw new Error(`Failed to parse public environment variables: ${error}`);
  }

  return _publicEnvVars!;
};

export function config() {
  if (typeof document === "undefined") {
    const process = globalThis.process;
    return {
      /**
       * Public origin as in the browser
       */
      SITE_URL: process.env.VEKTOR_SITE_URL,
      /**
       * API host origin (usually same as site_url)
       */
      API_URL: process.env.VEKTOR_API_URL,
      /**
       * Host origin for sync server
       */
      COLLABORATION_HOST: process.env.VEKTOR_COLLABORATION_HOST,

      NO_AUTH: process.env.VEKTOR_NO_AUTH,
      IN_MEMORY_DB: process.env.VEKTOR_IN_MEMORY_DB,
      /**
       * Auth database connection URL. The URL scheme selects the database mode:
       * file: for local storage, libsql:/https: for hosted libSQL.
       * Remote credentials may be supplied with the authToken query parameter.
       */
      DATABASE_URL: process.env.VEKTOR_DATABASE_URL,
      /**
       * Where the local auth database and space databases live, `./data` by
       * default. Set per test run so a suite never reads the accounts and spaces
       * a developer accumulated in the working copy.
       */
      DATA_DIR: process.env.VEKTOR_DATA_DIR,

      /**
       * Bucket for uploaded files. Set it to store them in S3-compatible object
       * storage instead of under DATA_DIR; everything below is then read too.
       */
      S3_BUCKET: process.env.VEKTOR_S3_BUCKET,
      /** Endpoint of a non-AWS S3 service (MinIO, RustFS, R2, Ceph). */
      S3_ENDPOINT: process.env.VEKTOR_S3_ENDPOINT,
      S3_REGION: process.env.VEKTOR_S3_REGION,
      /** Falls back to the instance/task credentials Bun's S3 client finds. */
      S3_ACCESS_KEY_ID: process.env.VEKTOR_S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.VEKTOR_S3_SECRET_ACCESS_KEY,
      S3_SESSION_TOKEN: process.env.VEKTOR_S3_SESSION_TOKEN,
      /**
       * Set to "1"/"true" for `bucket.host` addressing. Path-style is the
       * default because self-hosted services generally only speak it.
       */
      S3_VIRTUAL_HOSTED_STYLE: process.env.VEKTOR_S3_VIRTUAL_HOSTED_STYLE,
      /** Key prefix, for a bucket shared with something else. */
      S3_PREFIX: process.env.VEKTOR_S3_PREFIX,
      NODE_ENV: process.env.NODE_ENV,

      /**
       * Set to "1"/"true" when a trusted reverse proxy fronts the app; only
       * then are X-Forwarded-* headers honored.
       */
      TRUST_PROXY: process.env.VEKTOR_TRUST_PROXY,
      /** Hard cap (bytes) for buffered API request bodies. */
      MAX_REQUEST_BYTES: process.env.VEKTOR_MAX_REQUEST_BYTES,

      /** Set to "0"/"false" to turn API rate limiting off entirely. */
      RATE_LIMIT: process.env.VEKTOR_RATE_LIMIT,
      /** Requests per window on routes without a tighter rule. */
      RATE_LIMIT_MAX: process.env.VEKTOR_RATE_LIMIT_MAX,
      /** Rate limit window, in seconds. */
      RATE_LIMIT_WINDOW: process.env.VEKTOR_RATE_LIMIT_WINDOW,
      /**
       * Killswitch: comma-separated rate limit keys to refuse outright, as they
       * appear in the 429 log line (`ip:<addr>`, `user:<id>`).
       */
      RATE_LIMIT_BLOCK: process.env.VEKTOR_RATE_LIMIT_BLOCK,
      /**
       * How many spaces one user may have created and still own, `50` when
       * unset and unlimited at `0`. Each space allocates its own database, so
       * an unbounded count is a disk and file-descriptor budget handed to
       * whoever signs up.
       */
      MAX_SPACES_PER_USER: process.env.VEKTOR_MAX_SPACES_PER_USER,
      /**
       * How many space databases stay open at once, `128` when unset and
       * unlimited at `0`. Reached, the least recently used idle connections are
       * closed; the next request for one reopens it.
       */
      MAX_OPEN_SPACE_DBS: process.env.VEKTOR_MAX_OPEN_SPACE_DBS,
      /**
       * How long a deleted space's database and uploads are kept before they
       * are purged, in days; `30` when unset. `0` purges as part of the delete,
       * which leaves no window to recover a space deleted by mistake.
       */
      SPACE_RETENTION_DAYS: process.env.VEKTOR_SPACE_RETENTION_DAYS,

      /** Default window length of a new series, in seconds (`3600`). */
      SERIES_WINDOW_SECONDS: process.env.VEKTOR_SERIES_WINDOW_SECONDS,
      /** Points one append may carry (`1000`). */
      SERIES_MAX_BATCH: process.env.VEKTOR_SERIES_MAX_BATCH,
      /** Default segments per window before it is compacted early (`20`). */
      SERIES_COMPACT_AFTER_SEGMENTS: process.env.VEKTOR_SERIES_COMPACT_AFTER_SEGMENTS,
      /** How far ahead of the server clock a point may be (`300`). */
      SERIES_MAX_FUTURE_SECONDS: process.env.VEKTOR_SERIES_MAX_FUTURE_SECONDS,
      /** Bytes of decoded series objects kept in memory (`67108864`). */
      SERIES_CACHE_BYTES: process.env.VEKTOR_SERIES_CACHE_BYTES,
      /** Points a query may scan after pruning (`5000000`). */
      SERIES_MAX_SCAN_POINTS: process.env.VEKTOR_SERIES_MAX_SCAN_POINTS,
      /** Time buckets one query may return (`10000`). */
      SERIES_MAX_BUCKETS: process.env.VEKTOR_SERIES_MAX_BUCKETS,
      /** Distinct `groupBy` values one query may return (`1000`). */
      SERIES_MAX_GROUPS: process.env.VEKTOR_SERIES_MAX_GROUPS,
      /** Distinct strings a column keeps as an exact set before a bloom filter (`256`). */
      SERIES_MAX_COLUMN_VALUES: process.env.VEKTOR_SERIES_MAX_COLUMN_VALUES,
      /** Events buffered per bus subscriber before it is dropped (`10000`). */
      EVENTS_SUBSCRIBER_QUEUE: process.env.VEKTOR_EVENTS_SUBSCRIBER_QUEUE,
      /** Workflow log lines are flushed to their series at least this often (`1000`). */
      WORKFLOW_LOG_FLUSH_MS: process.env.VEKTOR_WORKFLOW_LOG_FLUSH_MS,
      /** …or once this many lines are pending (`500`). */
      WORKFLOW_LOG_FLUSH_LINES: process.env.VEKTOR_WORKFLOW_LOG_FLUSH_LINES,
      /** Days a workflow run's log series is kept (`30`). */
      WORKFLOW_LOG_RETENTION_DAYS: process.env.VEKTOR_WORKFLOW_LOG_RETENTION_DAYS,

      /** Set to "1"/"true" to run a headless API server without the web frontend. */
      API_ONLY: process.env.VEKTOR_API_ONLY,
      /** Interface the HTTP server binds to (default 0.0.0.0). */
      SERVER_HOST: process.env.HOST,

      /**
       * Base URL of a Gravatar-compatible avatar API (e.g. https://gravatar.com
       * or a self-hosted Libravatar); `<host>/avatar/<email-hash>` is then used
       * for users whose login provider supplied no picture. Unset means no
       * lookup: it would disclose an email hash to that host, which would also
       * see the IP of everyone viewing the avatar.
       */
      GRAVATAR_URL: process.env.VEKTOR_GRAVATAR_URL,

      EMAIL_AUTH: process.env.VEKTOR_EMAIL_AUTH,
      /** "1" stops new accounts being created; existing users still sign in. */
      DISABLE_SIGNUP: process.env.VEKTOR_DISABLE_SIGNUP,
      REQUIRE_EMAIL_VERIFICATION: process.env.VEKTOR_REQUIRE_EMAIL_VERIFICATION,
      EMAIL_FROM: process.env.VEKTOR_EMAIL_FROM,
      SMTP_HOST: process.env.VEKTOR_SMTP_HOST,
      SMTP_PORT: process.env.VEKTOR_SMTP_PORT,
      /**
       * How the SMTP connection is encrypted: "starttls" (default) connects in
       * the clear and requires an upgrade, "implicit" starts the handshake at
       * the first byte, "off" never encrypts.
       */
      SMTP_TLS: process.env.VEKTOR_SMTP_TLS,
      /** Set to "0"/"false" to accept any SMTP server certificate. */
      SMTP_TLS_VERIFY: process.env.VEKTOR_SMTP_TLS_VERIFY,
      /** Name to verify the certificate against when it differs from SMTP_HOST. */
      SMTP_TLS_SERVERNAME: process.env.VEKTOR_SMTP_TLS_SERVERNAME,
      /**
       * CA bundle file and/or directory of CA certificates trusted for SMTP.
       * Setting either replaces the built-in root store for this connection.
       */
      SMTP_CA_FILE: process.env.VEKTOR_SMTP_CA_FILE,
      SMTP_CA_DIR: process.env.VEKTOR_SMTP_CA_DIR,
      SMTP_USER: process.env.VEKTOR_SMTP_USER,
      SMTP_PASSWORD: process.env.VEKTOR_SMTP_PASSWORD,

      /** CLI connection settings (vektor document/workflow commands). */
      CLI_HOST: process.env.VEKTOR_HOST,
      CLI_SPACE_ID: process.env.VEKTOR_SPACE_ID,
      CLI_ACCESS_TOKEN: process.env.VEKTOR_ACCESS_TOKEN,
      /** A job token from the server, given to the MCP server of an agent a node runs. */
      CLI_JOB_TOKEN: process.env.VEKTOR_JOB_TOKEN,

      /**
       * better-auth secret token
       */
      AUTH_SECRET: process.env.AUTH_SECRET,
      AUTH_LOGIN: process.env.AUTH_LOGIN,

      /**
       * OAuth configuration
       */
      OAUTH_PROVIDER_ID: process.env.OAUTH_PROVIDER_ID,
      OAUTH_CLIENT_ID: process.env.OAUTH_CLIENT_ID,
      OAUTH_CLIENT_SECRET: process.env.OAUTH_CLIENT_SECRET,
      OAUTH_SCOPES: process.env.OAUTH_SCOPES,
      OAUTH_AUTHORIZATION_URL: process.env.OAUTH_AUTHORIZATION_URL,
      OAUTH_TOKEN_URL: process.env.OAUTH_TOKEN_URL,
      OAUTH_USERINFO_URL: process.env.OAUTH_USERINFO_URL,
      OAUTH_REDIRECT_URI: process.env.OAUTH_REDIRECT_URI,
      /**
       * Comma-separated origins of the Vektor instances this one federates with.
       * Both sides must list each other: users of a peer sign in here, and ours there.
       */
      PEERS: process.env.VEKTOR_PEERS,
      /**
       * Headless auth: the OIDC issuer that authenticates this instance's users.
       * Set, the instance keeps no accounts or sessions of its own: it signs
       * people in at the issuer and trusts the JWT access tokens it issues.
       */
      AUTH_ISSUER: process.env.VEKTOR_AUTH_ISSUER,
      /** This instance's client id at the issuer. */
      AUTH_CLIENT_ID: process.env.VEKTOR_AUTH_CLIENT_ID,
      /** Unset for a public client, which signs in with PKCE alone. */
      AUTH_CLIENT_SECRET: process.env.VEKTOR_AUTH_CLIENT_SECRET,
      /** The `aud` access tokens must carry; the client id when unset. */
      AUTH_AUDIENCE: process.env.VEKTOR_AUTH_AUDIENCE,
      /** Space-separated scopes asked at sign-in (`openid profile email offline_access`). */
      AUTH_SCOPES: process.env.VEKTOR_AUTH_SCOPES,
      /** The access token claim holding the user's groups (`groups`). */
      AUTH_GROUPS_CLAIM: process.env.VEKTOR_AUTH_GROUPS_CLAIM,
      /** Seconds a group claim may age before the next re-read. 0 is off. */
      OAUTH_GROUP_SYNC_INTERVAL: process.env.OAUTH_GROUP_SYNC_INTERVAL,
      /**
       * Comma-separated OAuth group ids whose members may create spaces of
       * their own. Unset leaves creation open to every signed-in user, which is
       * what it has always been. Set but naming no usable group means nobody
       * may create one — a misconfigured allow list has to deny, not open up.
       */
      SPACE_CREATION_GROUPS: process.env.VEKTOR_SPACE_CREATION_GROUPS,

      /**
       * Comma-separated OAuth group ids whose members administer the instance:
       * owner on every space that exists, which is what lets them list and
       * delete spaces they do not belong to. Unset means nobody — the opposite
       * default to the allow list above, since an absent setting must not hand
       * everyone authority over every space.
       */
      ADMIN_GROUPS: process.env.VEKTOR_ADMIN_GROUPS,

      /**
       * Google social login. When both id and secret are set, a "Continue with
       * Google" option is shown on the login screen. The redirect URI defaults
       * to `${SITE_URL}/api/auth/callback/google` unless overridden.
       */
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI,

      SECRETS_ENCRYPTION_KEY: process.env.VEKTOR_SECRETS_ENCRYPTION_KEY,

      /** One provider and model shared by every space. */
      AI_PROVIDER: process.env.VEKTOR_AI_PROVIDER,
      AI_MODEL: process.env.VEKTOR_AI_MODEL,
      AI_API_KEY: process.env.VEKTOR_AI_API_KEY,
      AI_BASE_URL: process.env.VEKTOR_AI_BASE_URL,
      /** Maximum estimated tokens each space may use in a UTC week. */
      AI_WEEKLY_MAX_TOKENS: process.env.VEKTOR_AI_WEEKLY_MAX_TOKENS,

      /**
       * The integrated runner, this server's own job VM, is on unless this is
       * 0/false. Off, jobs and workflow scripts run only on runners and nodes
       * (docs/runners.md), so no job code runs on this server.
       */
      INTEGRATED_RUNNER: process.env.VEKTOR_INTEGRATED_RUNNER,
      /**
       * Allow server-side fetches of user-configured URLs — job `fetch`, and an AI
       * provider base URL — to reach loopback and private address ranges. Off by
       * default: that is where the internal API, the database and cloud metadata
       * endpoints live. Enabling it for a self-hosted Ollama also lets a space
       * owner aim the server at any internal host, with viewers reading the reply.
       */
      JOB_FETCH_ALLOW_PRIVATE: process.env.VEKTOR_JOB_FETCH_ALLOW_PRIVATE,
      /**
       * Allow job `fetch` to reach loopback (`localhost`, 127.0.0.0/8, `::1`) while
       * other private ranges stay blocked. This instance's own port stays closed, since
       * it would believe a job-chosen `X-Forwarded-For`; jobs use `apiFetch` for it.
       */
      JOB_FETCH_ALLOW_LOOPBACK: process.env.VEKTOR_JOB_FETCH_ALLOW_LOOPBACK,
      /**
       * Disk budget in bytes for `jobCache`, 512 MB by default. Entries live
       * under DATA_DIR and the least recently read ones are evicted once the
       * cache is over budget, so this is the only bound on what jobs cache.
       */
      JOB_CACHE_MAX_BYTES: process.env.VEKTOR_JOB_CACHE_MAX_BYTES,

      /**
       * OpenTelemetry log export (OTLP/HTTP, JSON encoding). Logs keep going to
       * stdout/stderr regardless; a collector base URL adds a second sink and
       * `/v1/logs` is appended to it. Standard OTEL_* names so an existing
       * collector deployment configures the app unchanged.
       */
      OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      /** Extra request headers as `k1=v1,k2=v2` (e.g. an ingest token). */
      OTEL_EXPORTER_OTLP_HEADERS: process.env.OTEL_EXPORTER_OTLP_HEADERS,
      /** Reported as `service.name`; defaults to "vektor". */
      OTEL_SERVICE_NAME: process.env.OTEL_SERVICE_NAME,

      /**
       * Base URL of the extension store this server browses and installs from.
       * Defaults to the official registry; set it empty to turn the in-app store
       * off, or point it at a mirror or a private registry. Only the origin is
       * used, and every registry request is pinned to it.
       */
      MARKETPLACE_URL: process.env.VEKTOR_MARKETPLACE_URL,

      /**
       * Comma-separated list of extension sources the server will accept.
       * Valid values: upload, marketplace, system.
       * Defaults to all sources when unset.
       * Example: VEKTOR_EXTENSION_ALLOWED_SOURCES=marketplace,system
       */
      EXTENSION_ALLOWED_SOURCES: process.env.VEKTOR_EXTENSION_ALLOWED_SOURCES,
    } as const;
  }

  const publicEnv = publicEnvVars();
  return {
    SITE_URL: publicEnv.VEKTOR_SITE_URL,
    API_URL: publicEnv.VEKTOR_API_URL,
    COLLABORATION_HOST: publicEnv.VEKTOR_COLLABORATION_HOST,
    NO_AUTH: publicEnv.VEKTOR_NO_AUTH,
    AUTH_LOGIN: publicEnv.AUTH_LOGIN,
    OAUTH_PROVIDER_ID: publicEnv.OAUTH_PROVIDER_ID,
    PEERS_ENABLED: publicEnv.VEKTOR_PEERS_ENABLED,
    GOOGLE_AUTH_ENABLED: publicEnv.GOOGLE_AUTH_ENABLED,
    EXTENSION_ALLOWED_SOURCES: publicEnv.VEKTOR_EXTENSION_ALLOWED_SOURCES,
    MARKETPLACE_ENABLED: publicEnv.VEKTOR_MARKETPLACE_ENABLED,
    AI_ENABLED: publicEnv.VEKTOR_AI_ENABLED,
  } as const;
}

/** Env var suffix for a provider id: `my-tracker` reads VEKTOR_OAUTH_MY_TRACKER_*. */
function integrationEnvPrefix(providerId: string): string {
  return `VEKTOR_OAUTH_${providerId.toUpperCase().replace(/-/g, "_")}`;
}

/**
 * Operator-supplied credentials for an extension-declared OAuth provider. The
 * provider itself comes from the extension manifest, so these names are derived
 * from its id rather than enumerated in `config()`.
 */
export function integrationOAuthEnv(providerId: string): {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  scopes: string[];
  envPrefix: string;
} {
  const env = globalThis.process?.env ?? {};
  const envPrefix = integrationEnvPrefix(providerId);
  const scopesRaw = env[`${envPrefix}_SCOPES`] ?? "";

  return {
    clientId: (env[`${envPrefix}_CLIENT_ID`] ?? "").trim(),
    clientSecret: (env[`${envPrefix}_CLIENT_SECRET`] ?? "").trim(),
    baseUrl: (env[`${envPrefix}_BASE_URL`] ?? "").trim(),
    scopes: scopesRaw.split(/[\s,]+/).filter(Boolean),
    envPrefix,
  };
}

/**
 * Whether this instance is served over HTTPS, and so whether a cookie it sets
 * must be `Secure`. Read from configuration rather than from a request: behind a
 * TLS-terminating proxy the request itself arrives over plain HTTP.
 */
export function isHttpsSite(): boolean {
  return (config().SITE_URL ?? "").startsWith("https://");
}

/**
 * True when the operator confirmed a trusted reverse proxy fronts the app
 * (VEKTOR_TRUST_PROXY=1/true); only then may X-Forwarded-* headers be honored.
 */
export function isTrustProxyEnabled(): boolean {
  const raw = config().TRUST_PROXY;
  return raw === "1" || raw === "true";
}

/**
 * Runtime environment exposed to the browser. Single source of truth for the
 * page routes and the Hono API adapter — only ever add non-secret
 * values here.
 */
export function getPublicEnv(): App.PublicEnv {
  const appConfig = config();
  return {
    VEKTOR_SITE_URL: appConfig.SITE_URL,
    VEKTOR_API_URL: appConfig.API_URL,
    VEKTOR_COLLABORATION_HOST: appConfig.COLLABORATION_HOST,
    AUTH_LOGIN: appConfig.AUTH_LOGIN,
    OAUTH_PROVIDER_ID: appConfig.OAUTH_PROVIDER_ID,
    VEKTOR_PEERS_ENABLED: appConfig.PEERS?.trim() ? "1" : undefined,
    VEKTOR_AI_ENABLED:
      appConfig.AI_MODEL?.trim() &&
      ((appConfig.AI_PROVIDER === "ollama" && appConfig.AI_BASE_URL?.trim()) ||
        (["anthropic", "openai", "openrouter", "opencode-zen", "opencode-go"].includes(
          appConfig.AI_PROVIDER ?? "",
        ) &&
          appConfig.AI_API_KEY?.trim()))
        ? "1"
        : undefined,
    // Never expose the client secret; only a boolean flag reaches the browser.
    GOOGLE_AUTH_ENABLED:
      appConfig.GOOGLE_CLIENT_ID?.trim() && appConfig.GOOGLE_CLIENT_SECRET?.trim()
        ? "1"
        : undefined,
    VEKTOR_NO_AUTH: appConfig.NO_AUTH,
    VEKTOR_EXTENSION_ALLOWED_SOURCES: appConfig.EXTENSION_ALLOWED_SOURCES,
    // Only whether a store exists reaches the browser: the UI needs it to decide
    // whether to offer the store tab, and the server proxies every actual call.
    VEKTOR_MARKETPLACE_ENABLED: marketplaceOrigin() ? "1" : undefined,
  };
}

/**
 * The registry a server browses when the operator names none.
 *
 * A store is just an HTTP contract (see `docs/extension-registry.md`), so
 * anyone may run one and `VEKTOR_MARKETPLACE_URL` points a server at it. This
 * default is only which store ships configured — the canonical host, not the
 * apex that redirects to it.
 */
export const DEFAULT_MARKETPLACE_URL = "https://www.vektorapp.org";

/**
 * Origin of the configured extension store, or null when the operator turned it
 * off with an empty `VEKTOR_MARKETPLACE_URL`. Only the origin survives: every
 * registry request is pinned to it, so a path here would be misleading.
 */
export function marketplaceOrigin(): string | null {
  const value = (config().MARKETPLACE_URL ?? DEFAULT_MARKETPLACE_URL).trim();
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** A positive integer setting, `defaultValue` when unset; anything else throws. */
export function positiveIntSetting(
  name: string,
  raw: string | undefined,
  defaultValue: number,
): number {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

export function getLocalOrigin(): string {
  const argv = globalThis.process?.argv ?? [];
  const portIdx = argv.indexOf("--port");
  const portArg =
    portIdx >= 0
      ? argv[portIdx + 1]
      : argv.find((arg) => arg.startsWith("--port="))?.slice("--port=".length);
  const port = portArg ?? "8080";
  return `http://127.0.0.1:${port}`;
}

/** Whether jobs that name no runner may run in this server's own job VM. */
export function isIntegratedRunnerEnabled(): boolean {
  const raw = config().INTEGRATED_RUNNER;
  return raw !== "0" && raw !== "false";
}

export function isInMemoryDb(): boolean {
  return config().IN_MEMORY_DB === "1";
}

export const LOCAL_USER_ID = "local";

export const LOCAL_USER = {
  id: LOCAL_USER_ID,
  name: "Local User",
  email: "local@localhost",
  emailVerified: true,
  image: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

export const LOCAL_SESSION = {
  id: "local-session",
  userId: LOCAL_USER_ID,
  token: "local",
  expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
  ipAddress: null,
  userAgent: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

export function isNoAuthMode(): boolean {
  return config().NO_AUTH === "1";
}

/** Whether users authenticate at an external OIDC issuer; see `AUTH_ISSUER`. */
export function isHeadlessAuth(): boolean {
  return !!config().AUTH_ISSUER?.trim();
}

if (typeof document === "undefined" && isHeadlessAuth()) {
  if (isNoAuthMode()) {
    throw new Error("VEKTOR_AUTH_ISSUER cannot be combined with VEKTOR_NO_AUTH=1");
  }
  if (config().PEERS?.trim()) {
    throw new Error("VEKTOR_AUTH_ISSUER cannot be combined with VEKTOR_PEERS");
  }
  if (!config().AUTH_CLIENT_ID?.trim()) {
    throw new Error("VEKTOR_AUTH_ISSUER needs VEKTOR_AUTH_CLIENT_ID");
  }
  if (!config().AUTH_SECRET?.trim()) {
    throw new Error("VEKTOR_AUTH_ISSUER needs AUTH_SECRET to seal its session cookie");
  }
}

// No-auth mode makes LOCAL_USER an unauthenticated super-user that bypasses
// every permission check. It must never be enabled in production — fail fast at
// startup rather than silently exposing all data. NODE_ENV alone is not a
// reliable signal (deployments may forget to set it), so also treat any
// non-local public origin as production-like.
// Server only: in the browser the runtime env script is not guaranteed to be in
// the document at module evaluation, and a client-side check guards nothing the
// server has not already refused to start with.
if (typeof document === "undefined" && isNoAuthMode()) {
  if (config().NODE_ENV === "production") {
    throw new Error(
      "VEKTOR_NO_AUTH=1 (no-auth super-user mode) cannot be used with NODE_ENV=production",
    );
  }

  const siteUrl = config().SITE_URL;
  if (siteUrl) {
    let hostname = "";
    try {
      hostname = new URL(siteUrl).hostname;
    } catch {
      // Unparseable SITE_URL: be conservative and treat it as non-local.
    }
    const isLocalHost =
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname.endsWith(".localhost");
    if (!isLocalHost) {
      throw new Error(
        `VEKTOR_NO_AUTH=1 (no-auth super-user mode) cannot be used with a non-local VEKTOR_SITE_URL (${siteUrl})`,
      );
    }
  }
}

declare global {
  // Exposed for ad-hoc inspection from the browser/server console.
  // biome-ignore lint: globalThis augmentation requires var
  var config: typeof import("./config.ts").config;
}

globalThis.config = config;
