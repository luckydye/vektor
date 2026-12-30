import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { createAuthClient } from "better-auth/client";
import { genericOAuthClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  plugins: [genericOAuthClient(), oauthProviderClient()],
});

let sessionPromise: ReturnType<typeof authClient.getSession> | null = null;
export function getSession() {
  if (typeof window === "undefined") {
    return authClient.getSession();
  }

  if (!sessionPromise) {
    sessionPromise = authClient.getSession();
  }
  return sessionPromise;
}

export function clearSessionCache() {
  sessionPromise = null;
}
