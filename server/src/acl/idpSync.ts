import { and, eq } from "drizzle-orm";
import { publishAuthorizationChange } from "#acl/events.ts";
import { sanitizeOAuthGroups } from "#acl/oauthGroups.ts";
import { type Auth, getAuth } from "#auth";
import { config, isHeadlessAuth, isNoAuthMode } from "#config";
import { type Database, getAuthDb } from "#db/client/connection.ts";
import { one } from "#db/client/query.ts";
import { account, user } from "#db/schema/auth.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";

const GROUPS_CLAIM = "wiki_groups";

const USERINFO_TIMEOUT_MS = 5_000;

export interface IdpSyncDeps {
  auth: Pick<Auth, "api">;
  authDb: Database;
  appConfig: ReturnType<typeof config>;
}

type UserSyncState = {
  checkedAt: number;
  inFlight?: Promise<void>;
  notFederated?: boolean;
};

export function createIdpGroupSync({ auth, authDb, appConfig }: IdpSyncDeps) {
  const configured = Number.parseInt(appConfig.OAUTH_GROUP_SYNC_INTERVAL ?? "", 10);
  const intervalMs =
    (Number.isFinite(configured) && configured >= 0 ? configured : 60) * 1000;
  const providerId = appConfig.OAUTH_PROVIDER_ID as string;
  const userInfoUrl = appConfig.OAUTH_USERINFO_URL as string;

  const enabled = !isNoAuthMode() && !!providerId && !!userInfoUrl && intervalMs > 0;

  const states = new Map<string, UserSyncState>();

  function readUserInfo(accessToken: string): Promise<Response> {
    return fetch(userInfoUrl, {
      headers: { Authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(USERINFO_TIMEOUT_MS),
    });
  }

  async function fetchClaims(userId: string): Promise<Record<string, unknown>> {
    const stored = await auth.api.getAccessToken({ body: { providerId, userId } });
    if (!stored.accessToken) throw new Error("no access token stored for account");

    let response = await readUserInfo(stored.accessToken);
    if (response.status === 401 || response.status === 403) {
      const fresh = await auth.api.refreshToken({ body: { providerId, userId } });
      if (!fresh.accessToken) throw new Error("refresh returned no access token");
      response = await readUserInfo(fresh.accessToken);
    }
    if (!response.ok) throw new Error(`userinfo responded ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  }

  async function reread(userId: string): Promise<boolean> {
    try {
      const federated = await one(
        authDb
          .select({ id: account.id })
          .from(account)
          .where(and(eq(account.userId, userId), eq(account.providerId, providerId))),
      );
      if (!federated) return false;

      const claims = await fetchClaims(userId);
      const groups = sanitizeOAuthGroups(claims[GROUPS_CLAIM]);
      const image = typeof claims.picture === "string" ? claims.picture : undefined;
      if (groups === undefined) {
        appLogger.warn("IdP userinfo carried no group claim; keeping stored groups", {
          userId,
          claim: GROUPS_CLAIM,
        });
      }

      const stored = await one(
        authDb
          .select({ groups: user.groups, image: user.image })
          .from(user)
          .where(eq(user.id, userId)),
      );
      if (!stored) return true;

      const changes = {
        ...(groups !== undefined && groups !== stored.groups ? { groups } : {}),
        ...(image !== undefined && image !== stored.image ? { image } : {}),
      };
      if (Object.keys(changes).length === 0) return true;

      await authDb
        .update(user)
        .set({ ...changes, updatedAt: new Date() })
        .where(eq(user.id, userId));
      if (changes.groups) {
        publishAuthorizationChange({ userId });
        appLogger.info("Refreshed OAuth groups from IdP", {
          userId,
          groups: changes.groups,
          previous: stored.groups,
        });
      }
    } catch (error) {
      appLogger.warn("Could not re-read OAuth groups from IdP", {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  return {
    enabled,

    ensureFresh(userId: string): Promise<void> | void {
      if (!enabled) return;

      const known = states.get(userId);
      if (known?.notFederated) return;
      if (known?.inFlight) return known.inFlight;
      if (known && Date.now() - known.checkedAt < intervalMs) return;

      const state: UserSyncState = { checkedAt: Date.now() };
      states.set(userId, state);
      state.inFlight = reread(userId)
        .then((federated) => {
          state.notFederated = !federated;
        })
        .finally(() => {
          state.inFlight = undefined;
        });
      return state.inFlight;
    },
  };
}

export type IdpGroupSync = ReturnType<typeof createIdpGroupSync>;

export async function ensureFreshGroups(
  platform: Platform,
  userId: string,
): Promise<void> {
  if (isHeadlessAuth()) return;
  platform.state.idpSync ??= createIdpGroupSync({
    auth: getAuth(platform),
    authDb: getAuthDb(platform),
    appConfig: config(),
  });
  await platform.state.idpSync.ensureFresh(userId);
}
