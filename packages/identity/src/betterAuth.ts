import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { genericOAuth, jwt } from "better-auth/plugins";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import { desktopAuth } from "./desktopAuth.ts";
import { NO_GROUPS, sanitizeOAuthGroups } from "./groups.ts";
import { mcpAudience } from "./mcpToken.ts";
import {
  federationOf,
  peerOAuthConfigs,
  peerFederation,
} from "./peerFederation.ts";
import * as schema from "./schema.ts";
import type { BuiltInConfig, Database } from "./types.ts";

function getGoogleConfig(config: BuiltInConfig) {
  const clientId = config.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = config.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return undefined;
  }
  return {
    google: {
      clientId,
      clientSecret,
      overrideUserInfoOnSignIn: true,
      disableSignUp: config.DISABLE_SIGNUP === "1",
      ...(config.GOOGLE_REDIRECT_URI ? { redirectURI: config.GOOGLE_REDIRECT_URI } : {}),
    },
  };
}

function getOAuthConfig(config: BuiltInConfig): GenericOAuthConfig[] {
  if (
    !config.OAUTH_PROVIDER_ID ||
    !config.OAUTH_CLIENT_ID ||
    !config.OAUTH_CLIENT_SECRET
  ) {
    return [];
  }
  return [
    {
      redirectURI: config.OAUTH_REDIRECT_URI,
      providerId: config.OAUTH_PROVIDER_ID,
      clientId: config.OAUTH_CLIENT_ID,
      clientSecret: config.OAUTH_CLIENT_SECRET,
      scopes: config.OAUTH_SCOPES?.split(","),
      authorizationUrl: config.OAUTH_AUTHORIZATION_URL,
      tokenUrl: config.OAUTH_TOKEN_URL,
      userInfoUrl: config.OAUTH_USERINFO_URL,
      overrideUserInfo: true,
      disableSignUp: config.DISABLE_SIGNUP === "1",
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

export function createAuth(config: BuiltInConfig, authDb: Database) {
  const googleConfig = getGoogleConfig(config);
  const federation = federationOf(config);
  const siteUrl = config.SITE_URL || "http://localhost:8080";

  return betterAuth({
    baseURL: config.SITE_URL || "http://localhost:8080",

    secret: config.AUTH_SECRET,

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
      enabled: config.EMAIL_AUTH === "1",
      minPasswordLength: 12,
      disableSignUp: config.DISABLE_SIGNUP === "1",
      requireEmailVerification: config.REQUIRE_EMAIL_VERIFICATION === "1",
    },

    rateLimit: {
      enabled: config.NODE_ENV !== "test",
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
      useSecureCookies: !!config.SITE_URL?.startsWith("https://"),
      cookiePrefix: "vektor",
    },

    trustedOrigins: config.trustedOrigins,

    socialProviders: googleConfig,

    ...(googleConfig
      ? {
          account: {
            accountLinking: {
              enabled: true,
              trustedProviders: ["google" as const],
              requireLocalEmailVerified: true,
              updateUserInfoOnLink: true,
            },
          },
        }
      : {}),

    plugins: [
      genericOAuth({
        config: [
          ...getOAuthConfig(config),
          ...(federation ? peerOAuthConfigs(federation) : []),
        ],
      }),
      desktopAuth(),
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider({
        loginPage: "/login",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access"],
        grantTypes: ["authorization_code", "refresh_token"],
        // MCP clients (Claude, Codex, …) register themselves before the person
        // signs in; the tokens still need a signed-in person and their consent.
        allowUnauthenticatedClientRegistration: true,
        validAudiences: [siteUrl, mcpAudience(config.SITE_URL)],
        silenceWarnings: { oauthAuthServerConfig: true, openidConfig: true },
      }),
      ...(federation ? [peerFederation(federation)] : []),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
