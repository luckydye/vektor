import { createBuiltInProvider } from "./builtIn.ts";
import { createNoAuthProvider } from "./noAuth.ts";
import { createOidcProvider } from "./oidc.ts";
import type { Identity, IdentityDeps, IdentityProvider } from "./types.ts";
import { createUserDirectory } from "./users.ts";

export type { LoginTarget } from "./peerFederation.ts";
export type {
  Database,
  Identity,
  RequestIdentity,
  UserAccount,
  UserDirectory,
} from "./types.ts";

function createProvider(deps: IdentityDeps): IdentityProvider {
  if (deps.everyoneIs) return createNoAuthProvider(deps.everyoneIs);
  if (deps.config.AUTH_ISSUER?.trim()) return createOidcProvider(deps);
  return createBuiltInProvider(deps);
}

export function createIdentity(deps: IdentityDeps): Identity {
  return { ...createProvider(deps), users: createUserDirectory(deps.db) };
}
