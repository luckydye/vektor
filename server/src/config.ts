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
      SITE_URL: process.env.VEKTOR_SITE_URL,
      SPACES_DOMAIN: process.env.VEKTOR_SPACES_DOMAIN,
      API_URL: process.env.VEKTOR_API_URL,
      COLLABORATION_HOST: process.env.VEKTOR_COLLABORATION_HOST,

      NO_AUTH: process.env.VEKTOR_NO_AUTH,
      NO_AUTH_KEY: process.env.VEKTOR_NO_AUTH_KEY,
      SPACES_OVERVIEW: process.env.VEKTOR_SPACES_OVERVIEW,
      IN_MEMORY_DB: process.env.VEKTOR_IN_MEMORY_DB,
      DATABASE_URL: process.env.VEKTOR_DATABASE_URL,
      DATA_DIR: process.env.VEKTOR_DATA_DIR,

      S3_BUCKET: process.env.VEKTOR_S3_BUCKET,
      S3_ENDPOINT: process.env.VEKTOR_S3_ENDPOINT,
      S3_REGION: process.env.VEKTOR_S3_REGION,
      S3_ACCESS_KEY_ID: process.env.VEKTOR_S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.VEKTOR_S3_SECRET_ACCESS_KEY,
      S3_SESSION_TOKEN: process.env.VEKTOR_S3_SESSION_TOKEN,
      S3_VIRTUAL_HOSTED_STYLE: process.env.VEKTOR_S3_VIRTUAL_HOSTED_STYLE,
      S3_PREFIX: process.env.VEKTOR_S3_PREFIX,
      NODE_ENV: process.env.NODE_ENV,

      TRUST_PROXY: process.env.VEKTOR_TRUST_PROXY,
      MAX_REQUEST_BYTES: process.env.VEKTOR_MAX_REQUEST_BYTES,

      RATE_LIMIT: process.env.VEKTOR_RATE_LIMIT,
      RATE_LIMIT_MAX: process.env.VEKTOR_RATE_LIMIT_MAX,
      RATE_LIMIT_WINDOW: process.env.VEKTOR_RATE_LIMIT_WINDOW,
      RATE_LIMIT_BLOCK: process.env.VEKTOR_RATE_LIMIT_BLOCK,
      MAX_SPACES_PER_USER: process.env.VEKTOR_MAX_SPACES_PER_USER,
      MAX_OPEN_SPACE_DBS: process.env.VEKTOR_MAX_OPEN_SPACE_DBS,
      SPACE_RETENTION_DAYS: process.env.VEKTOR_SPACE_RETENTION_DAYS,

      SERIES_WINDOW_SECONDS: process.env.VEKTOR_SERIES_WINDOW_SECONDS,
      SERIES_MAX_BATCH: process.env.VEKTOR_SERIES_MAX_BATCH,
      SERIES_COMPACT_AFTER_SEGMENTS: process.env.VEKTOR_SERIES_COMPACT_AFTER_SEGMENTS,
      SERIES_MAX_FUTURE_SECONDS: process.env.VEKTOR_SERIES_MAX_FUTURE_SECONDS,
      SERIES_CACHE_BYTES: process.env.VEKTOR_SERIES_CACHE_BYTES,
      SERIES_MAX_SCAN_POINTS: process.env.VEKTOR_SERIES_MAX_SCAN_POINTS,
      SERIES_MAX_BUCKETS: process.env.VEKTOR_SERIES_MAX_BUCKETS,
      SERIES_MAX_GROUPS: process.env.VEKTOR_SERIES_MAX_GROUPS,
      SERIES_MAX_COLUMN_VALUES: process.env.VEKTOR_SERIES_MAX_COLUMN_VALUES,
      EVENTS_SUBSCRIBER_QUEUE: process.env.VEKTOR_EVENTS_SUBSCRIBER_QUEUE,
      WORKFLOW_LOG_FLUSH_MS: process.env.VEKTOR_WORKFLOW_LOG_FLUSH_MS,
      WORKFLOW_LOG_FLUSH_LINES: process.env.VEKTOR_WORKFLOW_LOG_FLUSH_LINES,
      WORKFLOW_LOG_RETENTION_DAYS: process.env.VEKTOR_WORKFLOW_LOG_RETENTION_DAYS,

      API_ONLY: process.env.VEKTOR_API_ONLY,
      SERVER_HOST: process.env.HOST,

      GRAVATAR_URL: process.env.VEKTOR_GRAVATAR_URL,

      EMAIL_AUTH: process.env.VEKTOR_EMAIL_AUTH,
      DISABLE_SIGNUP: process.env.VEKTOR_DISABLE_SIGNUP,
      REQUIRE_EMAIL_VERIFICATION: process.env.VEKTOR_REQUIRE_EMAIL_VERIFICATION,
      EMAIL_FROM: process.env.VEKTOR_EMAIL_FROM,
      SMTP_HOST: process.env.VEKTOR_SMTP_HOST,
      SMTP_PORT: process.env.VEKTOR_SMTP_PORT,
      SMTP_TLS: process.env.VEKTOR_SMTP_TLS,
      SMTP_TLS_VERIFY: process.env.VEKTOR_SMTP_TLS_VERIFY,
      SMTP_TLS_SERVERNAME: process.env.VEKTOR_SMTP_TLS_SERVERNAME,
      SMTP_CA_FILE: process.env.VEKTOR_SMTP_CA_FILE,
      SMTP_CA_DIR: process.env.VEKTOR_SMTP_CA_DIR,
      SMTP_USER: process.env.VEKTOR_SMTP_USER,
      SMTP_PASSWORD: process.env.VEKTOR_SMTP_PASSWORD,

      CLI_HOST: process.env.VEKTOR_HOST,
      CLI_SPACE_ID: process.env.VEKTOR_SPACE_ID,
      CLI_ACCESS_TOKEN: process.env.VEKTOR_ACCESS_TOKEN,
      CLI_JOB_TOKEN: process.env.VEKTOR_JOB_TOKEN,

      AUTH_SECRET: process.env.AUTH_SECRET,
      AUTH_LOGIN: process.env.AUTH_LOGIN,

      OAUTH_PROVIDER_ID: process.env.OAUTH_PROVIDER_ID,
      OAUTH_CLIENT_ID: process.env.OAUTH_CLIENT_ID,
      OAUTH_CLIENT_SECRET: process.env.OAUTH_CLIENT_SECRET,
      OAUTH_SCOPES: process.env.OAUTH_SCOPES,
      OAUTH_AUTHORIZATION_URL: process.env.OAUTH_AUTHORIZATION_URL,
      OAUTH_TOKEN_URL: process.env.OAUTH_TOKEN_URL,
      OAUTH_USERINFO_URL: process.env.OAUTH_USERINFO_URL,
      OAUTH_REDIRECT_URI: process.env.OAUTH_REDIRECT_URI,
      PEERS: process.env.VEKTOR_PEERS,
      AUTH_ISSUER: process.env.VEKTOR_AUTH_ISSUER,
      AUTH_CLIENT_ID: process.env.VEKTOR_AUTH_CLIENT_ID,
      AUTH_CLIENT_SECRET: process.env.VEKTOR_AUTH_CLIENT_SECRET,
      AUTH_AUDIENCE: process.env.VEKTOR_AUTH_AUDIENCE,
      AUTH_SCOPES: process.env.VEKTOR_AUTH_SCOPES,
      AUTH_GROUPS_CLAIM: process.env.VEKTOR_AUTH_GROUPS_CLAIM,
      AUTH_LINK_BY_EMAIL: process.env.VEKTOR_AUTH_LINK_BY_EMAIL,
      OAUTH_GROUP_SYNC_INTERVAL: process.env.OAUTH_GROUP_SYNC_INTERVAL,
      SPACE_CREATION_GROUPS: process.env.VEKTOR_SPACE_CREATION_GROUPS,

      ADMIN_GROUPS: process.env.VEKTOR_ADMIN_GROUPS,
      ADMIN_TOKEN: process.env.VEKTOR_ADMIN_TOKEN,
      BILLING_URL: process.env.VEKTOR_BILLING_URL,

      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI,

      SECRETS_ENCRYPTION_KEY: process.env.VEKTOR_SECRETS_ENCRYPTION_KEY,

      AI_PROVIDER: process.env.VEKTOR_AI_PROVIDER,
      AI_MODEL: process.env.VEKTOR_AI_MODEL,
      AI_API_KEY: process.env.VEKTOR_AI_API_KEY,
      AI_BASE_URL: process.env.VEKTOR_AI_BASE_URL,
      AI_ACCOUNT_ID: process.env.VEKTOR_AI_ACCOUNT_ID,

      IMAGE_PROVIDER: process.env.VEKTOR_IMAGE_PROVIDER,
      IMAGE_MODEL: process.env.VEKTOR_IMAGE_MODEL,
      IMAGE_API_KEY: process.env.VEKTOR_IMAGE_API_KEY,
      IMAGE_BASE_URL: process.env.VEKTOR_IMAGE_BASE_URL,
      IMAGE_ACCOUNT_ID: process.env.VEKTOR_IMAGE_ACCOUNT_ID,

      SPEECH_URL: process.env.VEKTOR_SPEECH_URL,
      SPEECH_VOICES: process.env.VEKTOR_SPEECH_VOICES,

      TRANSCRIBE_BIN: process.env.VEKTOR_TRANSCRIBE_BIN,
      TRANSCRIBE_MODEL: process.env.VEKTOR_TRANSCRIBE_MODEL,
      TRANSCRIBE_THREADS: process.env.VEKTOR_TRANSCRIBE_THREADS,
      TRANSCRIBE_IDLE_MS: process.env.VEKTOR_TRANSCRIBE_IDLE_MS,
      TRANSCRIBE_MAX_SECONDS: process.env.VEKTOR_TRANSCRIBE_MAX_SECONDS,
      TRANSCRIBE_ENGINE: process.env.VEKTOR_TRANSCRIBE_ENGINE,
      TRANSCRIBE_TSTT_BIN: process.env.VEKTOR_TRANSCRIBE_TSTT_BIN,
      TRANSCRIBE_TSTT_MODEL: process.env.VEKTOR_TRANSCRIBE_TSTT_MODEL,
      TRANSCRIBE_TSTT_WASM: process.env.VEKTOR_TRANSCRIBE_TSTT_WASM,
      TRANSCRIBE_TSTT_LANGUAGE: process.env.VEKTOR_TRANSCRIBE_TSTT_LANGUAGE,
      TRANSCRIBE_ENABLED:
        (process.env.VEKTOR_TRANSCRIBE_BIN && process.env.VEKTOR_TRANSCRIBE_MODEL) ||
        (process.env.VEKTOR_TRANSCRIBE_TSTT_BIN &&
          process.env.VEKTOR_TRANSCRIBE_TSTT_MODEL) ||
        (process.env.VEKTOR_TRANSCRIBE_TSTT_WASM &&
          process.env.VEKTOR_TRANSCRIBE_TSTT_MODEL)
          ? "1"
          : undefined,

      INTEGRATED_RUNNER: process.env.VEKTOR_INTEGRATED_RUNNER,
      JOB_FETCH_ALLOW_PRIVATE: process.env.VEKTOR_JOB_FETCH_ALLOW_PRIVATE,
      JOB_FETCH_ALLOW_LOOPBACK: process.env.VEKTOR_JOB_FETCH_ALLOW_LOOPBACK,
      JOB_CACHE_MAX_BYTES: process.env.VEKTOR_JOB_CACHE_MAX_BYTES,

      OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      OTEL_EXPORTER_OTLP_HEADERS: process.env.OTEL_EXPORTER_OTLP_HEADERS,
      OTEL_SERVICE_NAME: process.env.OTEL_SERVICE_NAME,

      ERROR_REPORTS: process.env.VEKTOR_ERROR_REPORTS,
      ERROR_REPORT_URL: process.env.VEKTOR_ERROR_REPORT_URL,
      ERROR_REPORT_TOKEN: process.env.VEKTOR_ERROR_REPORT_TOKEN,
      ERROR_REPORT_MACHINE: process.env.VEKTOR_ERROR_REPORT_MACHINE,

      MARKETPLACE_URL: process.env.VEKTOR_MARKETPLACE_URL,

      EXTENSION_ALLOWED_SOURCES: process.env.VEKTOR_EXTENSION_ALLOWED_SOURCES,
    } as const;
  }

  const publicEnv = publicEnvVars();
  return {
    SITE_URL: publicEnv.VEKTOR_SITE_URL,
    SPACES_DOMAIN: publicEnv.VEKTOR_SPACES_DOMAIN,
    API_URL: publicEnv.VEKTOR_API_URL,
    COLLABORATION_HOST: publicEnv.VEKTOR_COLLABORATION_HOST,
    NO_AUTH: publicEnv.VEKTOR_NO_AUTH,
    SPACES_OVERVIEW: publicEnv.VEKTOR_SPACES_OVERVIEW,
    AUTH_LOGIN: publicEnv.AUTH_LOGIN,
    OAUTH_PROVIDER_ID: publicEnv.OAUTH_PROVIDER_ID,
    EXTENSION_ALLOWED_SOURCES: publicEnv.VEKTOR_EXTENSION_ALLOWED_SOURCES,
    MARKETPLACE_ENABLED: publicEnv.VEKTOR_MARKETPLACE_ENABLED,
    BILLING_URL: publicEnv.VEKTOR_BILLING_URL,
    AI_ENABLED: publicEnv.VEKTOR_AI_ENABLED,
    TRANSCRIBE_ENABLED: publicEnv.VEKTOR_TRANSCRIBE_ENABLED,
  } as const;
}

function integrationEnvPrefix(providerId: string): string {
  return `VEKTOR_OAUTH_${providerId.toUpperCase().replace(/-/g, "_")}`;
}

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

export function isHttpsSite(): boolean {
  return (config().SITE_URL ?? "").startsWith("https://");
}

export function isTrustProxyEnabled(): boolean {
  const raw = config().TRUST_PROXY;
  return raw === "1" || raw === "true";
}

export function getPublicEnv(): App.PublicEnv {
  const appConfig = config();
  return {
    VEKTOR_SITE_URL: appConfig.SITE_URL,
    VEKTOR_SPACES_DOMAIN: appConfig.SPACES_DOMAIN,
    VEKTOR_API_URL: appConfig.API_URL,
    VEKTOR_COLLABORATION_HOST: appConfig.COLLABORATION_HOST,
    AUTH_LOGIN: appConfig.AUTH_LOGIN,
    OAUTH_PROVIDER_ID: appConfig.OAUTH_PROVIDER_ID,
    VEKTOR_PEERS_ENABLED: appConfig.PEERS?.trim() ? "1" : undefined,
    VEKTOR_AI_ENABLED:
      appConfig.AI_MODEL?.trim() &&
      (appConfig.AI_PROVIDER === "workers-ai" ||
        (appConfig.AI_PROVIDER === "ollama" && appConfig.AI_BASE_URL?.trim()) ||
        (appConfig.AI_PROVIDER === "cloudflare" &&
          appConfig.AI_API_KEY?.trim() &&
          appConfig.AI_ACCOUNT_ID?.trim()) ||
        ([
          "anthropic",
          "openai",
          "openrouter",
          "hetzner",
          "opencode",
          "opencode-go",
        ].includes(appConfig.AI_PROVIDER ?? "") &&
          appConfig.AI_API_KEY?.trim()))
        ? "1"
        : undefined,
    GOOGLE_AUTH_ENABLED:
      appConfig.GOOGLE_CLIENT_ID?.trim() && appConfig.GOOGLE_CLIENT_SECRET?.trim()
        ? "1"
        : undefined,
    VEKTOR_NO_AUTH: appConfig.NO_AUTH,
    VEKTOR_SPACES_OVERVIEW: appConfig.SPACES_OVERVIEW,
    VEKTOR_EXTENSION_ALLOWED_SOURCES: appConfig.EXTENSION_ALLOWED_SOURCES,
    VEKTOR_MARKETPLACE_ENABLED: marketplaceOrigin() ? "1" : undefined,
    VEKTOR_BILLING_URL: billingUrl() ?? undefined,
    VEKTOR_TRANSCRIBE_ENABLED:
      (appConfig.TRANSCRIBE_BIN?.trim() && appConfig.TRANSCRIBE_MODEL?.trim()) ||
      (appConfig.TRANSCRIBE_TSTT_BIN?.trim() &&
        appConfig.TRANSCRIBE_TSTT_MODEL?.trim()) ||
      (appConfig.TRANSCRIBE_TSTT_WASM?.trim() && appConfig.TRANSCRIBE_TSTT_MODEL?.trim())
        ? "1"
        : undefined,
  };
}

const DEFAULT_MARKETPLACE_URL = "https://www.vektorapp.org";

export function marketplaceOrigin(): string | null {
  const value = (config().MARKETPLACE_URL ?? DEFAULT_MARKETPLACE_URL).trim();
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function billingUrl(): string | null {
  const value = (config().BILLING_URL ?? "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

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

export function isIntegratedRunnerEnabled(): boolean {
  const raw = config().INTEGRATED_RUNNER;
  return raw !== "0" && raw !== "false";
}

/** Whether the instance has the page that lists and manages all spaces and users. */
export function hasSpacesOverview(): boolean {
  const raw = config().SPACES_OVERVIEW;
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

/** The one user of no-auth mode, who may do everything. */
export function isNoAuthUser(userId: string): boolean {
  return isNoAuthMode() && userId === LOCAL_USER_ID;
}

/** Origins a browser may send authenticated requests from. */
export function trustedOrigins(): string[] {
  const { SITE_URL, NODE_ENV } = config();
  const includeLocalhost =
    !SITE_URL || import.meta.env.DEV || NODE_ENV === "development" || NODE_ENV === "test";
  return [
    ...(includeLocalhost
      ? [
          "http://127.0.0.1:8080",
          "http://localhost:8080",
          "http://127.0.0.1:4321",
          "http://localhost:4321",
        ]
      : []),
    ...(SITE_URL ? [SITE_URL] : []),
  ];
}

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

function requireSpacesDomain(domain: string): void {
  const { SITE_URL } = config();
  if (!SITE_URL) throw new Error("VEKTOR_SPACES_DOMAIN needs VEKTOR_SITE_URL");
  const { hostname } = new URL(SITE_URL);
  if (hostname !== domain && !hostname.endsWith(`.${domain}`)) {
    throw new Error(
      `VEKTOR_SITE_URL has to be on VEKTOR_SPACES_DOMAIN (${domain}), or a session does not reach the spaces`,
    );
  }
  if (!isHeadlessAuth() && !isNoAuthMode()) {
    throw new Error("VEKTOR_SPACES_DOMAIN needs sign-in through VEKTOR_AUTH_ISSUER");
  }
}

if (typeof document === "undefined") {
  const domain = globalThis.process.env.VEKTOR_SPACES_DOMAIN?.trim().toLowerCase();
  if (domain) requireSpacesDomain(domain);
}

if (typeof document === "undefined" && !isNoAuthMode()) {
  if (config().NO_AUTH_KEY) {
    throw new Error("VEKTOR_NO_AUTH_KEY needs VEKTOR_NO_AUTH=1");
  }
}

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
    } catch {}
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
  // biome-ignore lint: globalThis augmentation requires var
  var config: typeof import("./config.ts").config;
}

globalThis.config = config;
