import { type Auth, createAuth } from "./betterAuth.ts";
import { createIdpGroupSync, type IdpGroupSync } from "./groupSync.ts";
import { resolveMcpBearer } from "./mcpToken.ts";
import { federationOf, syncPeerClients } from "./peerFederation.ts";
import type { BuiltInConfig, CreateProvider } from "./types.ts";
import { createUserDirectory } from "./users.ts";

/** Accounts and sessions of this instance's own, kept by better-auth. */
export function builtIn(config: BuiltInConfig): CreateProvider {
  return ({ db, logger, onGroupsChanged }) => {
    let auth: Auth | undefined;
    let groupSync: IdpGroupSync | undefined;
    const users = createUserDirectory(db);

    function getAuth(): Auth {
      auth ??= createAuth(config, db());
      return auth;
    }

    return {
      prepare: () => syncPeerClients(db(), federationOf(config)),
      async resolve(headers) {
        const authenticated = await getAuth().api.getSession({ headers });
        if (authenticated) {
          return { user: authenticated.user, session: authenticated.session };
        }
        return (
          (await resolveMcpBearer(config, db, headers)) ?? {
            user: null,
            session: null,
          }
        );
      },
      handle: (request) => getAuth().handler(request),
      signInPath: () => null,
      async refreshGroups(userId) {
        groupSync ??= createIdpGroupSync({
          auth: getAuth(),
          authDb: db(),
          config,
          logger,
          onGroupsChanged,
        });
        await groupSync.ensureFresh(userId);
      },
      async updateProfile(userId, patch, headers) {
        const authenticated = await getAuth().api.getSession({ headers });
        if (authenticated?.user.id === userId) {
          const body: { name?: string; image?: string | null } = {};
          if (patch.name !== undefined) body.name = patch.name;
          if (patch.image !== undefined) body.image = patch.image;
          const result = await getAuth().api.updateUser({
            headers,
            body,
            returnHeaders: true,
          });
          const updated = await users.get(userId);
          if (!updated) return null;
          const setCookies = result.headers.getSetCookie();
          return {
            user: updated,
            ...(setCookies.length > 0 ? { setCookies } : {}),
          };
        }

        const updated = await users.update(userId, patch);
        return updated ? { user: updated } : null;
      },
    };
  };
}
