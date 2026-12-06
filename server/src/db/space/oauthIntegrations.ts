import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

/** Provider ids come from installed extension manifests, so any slug is valid. */
export type OAuthIntegrationProvider = string;

export interface OAuthIntegrationConnection {
  id: string;
  provider: OAuthIntegrationProvider;
  userId: string;
  externalAccountId: string;
  externalUsername: string | null;
  instanceUrl: string | null;
  /** Set when the provider registered a client for this user. */
  clientId: string | null;
  aiModel: string | null;
  scope: string | null;
  accessTokenExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

export interface OAuthIntegrationTokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scope: string | null;
}

export interface OAuthIntegrationCredential extends OAuthIntegrationConnection {
  accessToken: string;
  refreshToken: string | null;
}

type CoreConnection = Omit<
  OAuthIntegrationConnection,
  "accessTokenExpiresAt" | "createdAt" | "updatedAt" | "lastUsedAt"
> & {
  accessTokenExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
};

type CoreCredential = Omit<
  OAuthIntegrationCredential,
  "accessTokenExpiresAt" | "createdAt" | "updatedAt" | "lastUsedAt"
> & {
  accessTokenExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
};

function toConnection(row: CoreConnection): OAuthIntegrationConnection {
  return {
    ...row,
    externalUsername: row.externalUsername ?? null,
    instanceUrl: row.instanceUrl ?? null,
    clientId: row.clientId ?? null,
    aiModel: row.aiModel ?? null,
    scope: row.scope ?? null,
    accessTokenExpiresAt:
      row.accessTokenExpiresAt === null
        ? null
        : new Date(row.accessTokenExpiresAt * 1000),
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
    lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt * 1000),
  };
}

function toCredential(row: CoreCredential): OAuthIntegrationCredential {
  return {
    ...toConnection(row),
    accessToken: row.accessToken,
    refreshToken: row.refreshToken,
  };
}

export async function listOAuthIntegrationsForUser(
  s: SpaceStore,
  userId: string,
): Promise<OAuthIntegrationConnection[]> {
  const rows = await invoke<CoreConnection[]>(s, "oauth.list", { userId });
  return rows.map(toConnection);
}

export async function getOAuthIntegrationForUser(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
): Promise<OAuthIntegrationConnection | null> {
  const row = await invoke<CoreConnection | null>(s, "oauth.get", {
    userId,
    provider,
  });
  return row ? toConnection(row) : null;
}

export async function getOAuthIntegrationByExternalAccount(
  s: SpaceStore,
  provider: OAuthIntegrationProvider,
  externalAccountId: string,
): Promise<OAuthIntegrationConnection | null> {
  try {
    const row = await invoke<CoreConnection | null>(s, "oauth.getByExternalAccount", {
      provider,
      externalAccountId,
    });
    return row ? toConnection(row) : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Nothing stops two users linking one external account; picking either would credit the wrong person.
    if (message.startsWith("conflict: ")) {
      throw new Error(message.slice("conflict: ".length));
    }
    throw error;
  }
}

export async function getOAuthIntegrationCredentialForUser(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
): Promise<OAuthIntegrationCredential | null> {
  const row = await invoke<CoreCredential | null>(s, "oauth.credential", {
    userId,
    provider,
  });
  return row ? toCredential(row) : null;
}

export async function upsertOAuthIntegrationForUser(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
  externalAccountId: string,
  externalUsername: string | null,
  instanceUrl: string | null,
  clientId: string | null,
  tokenSet: OAuthIntegrationTokenSet,
): Promise<OAuthIntegrationConnection> {
  const row = await invoke<CoreConnection>(s, "oauth.upsert", {
    userId,
    provider,
    externalAccountId,
    externalUsername,
    instanceUrl,
    clientId,
    tokenSet,
  });
  return toConnection(row);
}

export async function updateOAuthIntegrationTokenSet(
  s: SpaceStore,
  integrationId: string,
  tokenSet: OAuthIntegrationTokenSet,
): Promise<void> {
  await invoke(s, "oauth.updateTokens", { integrationId, tokenSet });
}

/**
 * Picks the model the user's agent chats run on. One integration provides the
 * agent at a time, so picking a model on one clears it on the others.
 */
export async function setOAuthIntegrationAIModel(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
  aiModel: string | null,
): Promise<void> {
  await invoke(s, "oauth.setAiModel", { userId, provider, aiModel });
}

export async function deleteOAuthIntegrationForUser(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
): Promise<boolean> {
  return invoke<boolean>(s, "oauth.delete", { userId, provider });
}

export async function createOAuthIntegrationState(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
  state: string,
  codeVerifier: string,
  redirectTo: string | null,
  instanceUrl: string | null,
  ttlMs = 10 * 60 * 1000,
): Promise<void> {
  await invoke(s, "oauth.createState", {
    userId,
    provider,
    state,
    codeVerifier,
    redirectTo,
    instanceUrl,
    ttlSecs: Math.round(ttlMs / 1000),
  });
}

export async function consumeOAuthIntegrationState(
  s: SpaceStore,
  userId: string,
  provider: OAuthIntegrationProvider,
  state: string,
): Promise<{
  codeVerifier: string;
  redirectTo: string | null;
  instanceUrl: string | null;
} | null> {
  return invoke<{
    codeVerifier: string;
    redirectTo: string | null;
    instanceUrl: string | null;
  } | null>(s, "oauth.consumeState", { userId, provider, state });
}
