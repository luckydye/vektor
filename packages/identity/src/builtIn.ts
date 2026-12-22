import { type Auth, createAuth } from "./betterAuth.ts";
import { createIdpGroupSync, type IdpGroupSync } from "./groupSync.ts";
import { federationOf, syncPeerClients } from "./peerFederation.ts";
import type { BuiltInConfig, CreateProvider } from "./types.ts";

/** Accounts and sessions of this instance's own, kept by better-auth. */
export function builtIn(config: BuiltInConfig): CreateProvider {
  return ({ db, logger, onGroupsChanged }) => {
    let auth: Auth | undefined;
    let groupSync: IdpGroupSync | undefined;

    function getAuth(): Auth {
      auth ??= createAuth(config, db());
      return auth;
    }

    return {
      prepare: () => syncPeerClients(db(), federationOf(config)),
      async resolve(headers) {
        const authenticated = await getAuth().api.getSession({ headers });
        if (!authenticated) return { user: null, session: null };
        return { user: authenticated.user, session: authenticated.session };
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
    };
  };
}
