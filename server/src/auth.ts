import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { genericOAuth } from "better-auth/plugins";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import { NO_GROUPS, sanitizeOAuthGroups } from "#acl/oauthGroups.ts";
import { config, isHeadlessAuth, isHttpsSite } from "./config.ts";
import type { Database } from "./db/client/connection.ts";
import { getAuthDb } from "./db/client/connection.ts";
import * as schema from "./db/schema/auth.ts";
import { desktopAuth } from "./desktopAuth.ts";
import { federationOf, federationPlugins, peerOAuthConfigs } from "./peerFederation.ts";
import type { Platform } from "./platform/platform.ts";

type AppConfig = ReturnType<typeof config>;

function trustedOriginsFor(appConfig: AppConfig): string[] {
  return [
    "http://127.0.0.1:8080",
    "http://localhost:8080",
    "http://127.0.0.1:4321",
    "http://localhost:4321",
    ...(appConfig.SITE_URL ? [appConfig.SITE_URL] : []),
  ];
}

function getGoogleConfig(appConfig: AppConfig) {
  const clientId = appConfig.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = appConfig.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return undefined;
  }
  return {
    google: {
      clientId,
      clientSecret,
      overrideUserInfoOnSignIn: true,
      disableSignUp: appConfig.DISABLE_SIGNUP === "1",
      ...(appConfig.GOOGLE_REDIRECT_URI
        ? { redirectURI: appConfig.GOOGLE_REDIRECT_URI }
        : {}),
    },
  };
}

function getOAuthConfig(appConfig: AppConfig): GenericOAuthConfig[] {
  if (
    !appConfig.OAUTH_PROVIDER_ID ||
    !appConfig.OAUTH_CLIENT_ID ||
    !appConfig.OAUTH_CLIENT_SECRET
  ) {
    return [];
  }
  return [
    {
      redirectURI: appConfig.OAUTH_REDIRECT_URI,
      providerId: appConfig.OAUTH_PROVIDER_ID,
      clientId: appConfig.OAUTH_CLIENT_ID,
      clientSecret: appConfig.OAUTH_CLIENT_SECRET,
      scopes: appConfig.OAUTH_SCOPES?.split(","),
      authorizationUrl: appConfig.OAUTH_AUTHORIZATION_URL,
      tokenUrl: appConfig.OAUTH_TOKEN_URL,
      userInfoUrl: appConfig.OAUTH_USERINFO_URL,
      overrideUserInfo: true,
      disableSignUp: appConfig.DISABLE_SIGNUP === "1",
      mapProfileToUser: async (profile) => ({
        id: profile.id,
        email: profile.email,
        name: profile.name,
        image: profile.image,
        emailVerified: profile.emailVerified || false,
        groups: sanitizeOAuthGroups(profile.wiki_groups),
      }),
    },
  ];
}

export function createAuth(appConfig: AppConfig, authDb: Database) {
  const googleConfig = getGoogleConfig(appConfig);
  const federation = federationOf(appConfig);

  return betterAuth({
    baseURL: appConfig.SITE_URL || "http://localhost:8080",

    secret: appConfig.AUTH_SECRET,

    database: drizzleAdapter(authDb, {
      provider: "sqlite",
      schema,
      usePlural: false,
    }),

    session: {
      cookieCache: {
        enabled: true,
        strategy: "jwe",
        maxAge: 5 * 60,
      },
    },

    user: {
      additionalFields: {
        groups: {
          type: "string",
          required: false,
          defaultValue: NO_GROUPS,
          input: false,
        },
      },
    },

    emailAndPassword: {
      enabled: !!import.meta.env.DEV || appConfig.EMAIL_AUTH === "1",
      minPasswordLength: 12,
      disableSignUp: appConfig.DISABLE_SIGNUP === "1",
      requireEmailVerification: appConfig.REQUIRE_EMAIL_VERIFICATION === "1",
    },

    rateLimit: {
      enabled: appConfig.NODE_ENV !== "test",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
        "/forget-password": { window: 60, max: 3 },
        "/desktop-handoff/complete": { window: 60, max: 10 },
        "/federation/resolve": { window: 60, max: 10 },
      },
    },

    advanced: {
      useSecureCookies: isHttpsSite(),
      cookiePrefix: "vektor",
    },

    trustedOrigins: trustedOriginsFor(appConfig),

    socialProviders: googleConfig,

    ...(googleConfig
      ? {
          account: {
            accountLinking: {
              enabled: true,
              trustedProviders: ["google" as const],
              requireLocalEmailVerified: false,
              updateUserInfoOnLink: true,
            },
          },
        }
      : {}),

    plugins: [
      genericOAuth({
        config: [
          ...getOAuthConfig(appConfig),
          ...(federation ? peerOAuthConfigs(federation) : []),
        ],
      }),
      desktopAuth(),
      ...(federation ? federationPlugins(federation) : []),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

export function authTrustedOrigins(): string[] {
  return trustedOriginsFor(config());
}

export function getAuth(platform: Platform): Auth {
  if (isHeadlessAuth()) {
    throw new Error("better-auth is not used under headless auth (VEKTOR_AUTH_ISSUER)");
  }
  platform.state.auth ??= createAuth(config(), getAuthDb(platform));
  return platform.state.auth;
}
