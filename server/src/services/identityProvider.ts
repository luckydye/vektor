import { builtIn, type CreateProvider, noAuth, oidc } from "@vektorapp/identity";
import { config, isNoAuthMode, LOCAL_SESSION, LOCAL_USER, trustedOrigins } from "#config";

/** How people sign in to this server, as its settings say. */
export function identityProvider(): CreateProvider {
  if (isNoAuthMode()) return noAuth({ user: LOCAL_USER, session: LOCAL_SESSION });

  const { AUTH_ISSUER, ...settings } = config();
  if (AUTH_ISSUER?.trim()) return oidc({ ...settings, AUTH_ISSUER });

  return builtIn({
    ...settings,
    ...(import.meta.env.DEV ? { EMAIL_AUTH: "1" } : {}),
    trustedOrigins: trustedOrigins(),
  });
}
