import { and, eq } from "drizzle-orm";
import type { Auth } from "./betterAuth.ts";
import { sanitizeOAuthGroups } from "./groups.ts";
import { account, user } from "./schema.ts";
import type { BuiltInConfig, Database, ProviderDeps } from "./types.ts";

const GROUPS_CLAIM = "wiki_groups";

const USERINFO_TIMEOUT_MS = 5_000;

interface IdpSyncDeps extends Pick<ProviderDeps, "logger" | "onGroupsChanged"> {
  auth: Pick<Auth, "api">;
  authDb: Database;
  config: BuiltInConfig;
}

type UserSyncState = {
  checkedAt: number;
  inFlight?: Promise<void>;
  notFederated?: boolean;
};

export function createIdpGroupSync({
  auth,
  authDb,
  config,
  logger,
  onGroupsChanged,
}: IdpSyncDeps) {
  const configured = Number.parseInt(config.OAUTH_GROUP_SYNC_INTERVAL ?? "", 10);
  const intervalMs =
    (Number.isFinite(configured) && configured >= 0 ? configured : 60) * 1000;
  const providerId = config.OAUTH_PROVIDER_ID as string;
  const userInfoUrl = config.OAUTH_USERINFO_URL as string;

  const enabled = !!providerId && !!userInfoUrl && intervalMs > 0;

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
      const [federated] = await authDb
        .select({ id: account.id })
        .from(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, providerId)));
      if (!federated) return false;

      const claims = await fetchClaims(userId);
      const groups = sanitizeOAuthGroups(claims[GROUPS_CLAIM]);
      const image = typeof claims.picture === "string" ? claims.picture : undefined;
      if (groups === undefined) {
        logger.warn("IdP userinfo carried no group claim; keeping stored groups", {
          userId,
          claim: GROUPS_CLAIM,
        });
      }

      const [stored] = await authDb
        .select({ groups: user.groups, image: user.image })
        .from(user)
        .where(eq(user.id, userId));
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
        onGroupsChanged(userId);
        logger.info("Refreshed OAuth groups from IdP", {
          userId,
          groups: changes.groups,
          previous: stored.groups,
        });
      }
    } catch (error) {
      logger.warn("Could not re-read OAuth groups from IdP", {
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
