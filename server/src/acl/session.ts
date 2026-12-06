import { resolveHeadlessIdentity } from "#acl/oidcSession.ts";
import { getAuth } from "#auth";
import { isHeadlessAuth, isNoAuthMode, LOCAL_SESSION, LOCAL_USER } from "#config";
import type { Platform } from "#platform/platform.ts";

export interface RequestIdentity {
  user: App.Locals["user"];
  session: App.Locals["session"];
  setCookie?: string;
  bearer?: boolean;
}

export async function resolveRequestIdentity(
  platform: Platform,
  headers: Headers,
): Promise<RequestIdentity> {
  if (isNoAuthMode()) {
    return { user: LOCAL_USER, session: LOCAL_SESSION };
  }
  if (isHeadlessAuth()) {
    return await resolveHeadlessIdentity(platform, headers);
  }

  const authenticated = await getAuth(platform).api.getSession({ headers });
  if (!authenticated) return { user: null, session: null };

  return { user: authenticated.user, session: authenticated.session };
}
