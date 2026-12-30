import type { CreateProvider, Identity, ProviderDeps } from "./types.ts";
import { createUserDirectory } from "./users.ts";

export { builtIn } from "./builtIn.ts";
export { mcpAudience, mcpOAuthIssuer, mcpOAuthOrigin } from "./mcpToken.ts";
export { noAuth } from "./noAuth.ts";
export { oidc } from "./oidc.ts";
export type { LoginTarget } from "./peerFederation.ts";
export type {
  CreateProvider,
  Database,
  Identity,
  ProfileUpdateResult,
  RequestIdentity,
  UserAccount,
  UserDirectory,
  UserProfileUpdate,
} from "./types.ts";

export function createIdentity(provider: CreateProvider, deps: ProviderDeps): Identity {
  return { ...provider(deps), users: createUserDirectory(deps.db) };
}
