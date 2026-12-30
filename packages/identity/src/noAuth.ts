import { constantTimeEqual } from "better-auth/crypto";
import { ANONYMOUS } from "./accounts.ts";
import { readCookie } from "./cookies.ts";
import type { CreateProvider, RequestIdentity } from "./types.ts";

const KEY_COOKIE = "vektor.local-key";
const KEY_PATH = "/api/auth/local";

/** Everyone is the same person, without signing in; with a `key`, only whoever brings it. */
export function noAuth(everyoneIs: RequestIdentity, key?: string): CreateProvider {
  const matches = (value: string | null | undefined) =>
    !!key && !!value && constantTimeEqual(value, key);

  /** Trades the key for a cookie and goes on to `next`, a path of this server. */
  function enter(url: URL): Response {
    if (!matches(url.searchParams.get("key"))) {
      return Response.json({ error: "Wrong key" }, { status: 403 });
    }
    const next = new URL(url.searchParams.get("next") ?? "/", url);
    if (next.origin !== url.origin) {
      return Response.json({ error: "Leads to another server" }, { status: 400 });
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: next.href,
        "Set-Cookie": `${KEY_COOKIE}=${key}; Path=/; HttpOnly; SameSite=Lax`,
        "Cache-Control": "no-store",
      },
    });
  }

  return () => ({
    prepare: async () => {},
    resolve: async (headers) =>
      !key || matches(readCookie(headers.get("cookie"), KEY_COOKIE))
        ? everyoneIs
        : ANONYMOUS,
    async handle(request, { user, session }) {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /api/auth/get-session") {
        return Response.json(user ? { user, session } : null);
      }
      if (key && route === `GET ${KEY_PATH}`) return enter(url);
      return Response.json(
        { error: "There is no sign-in in no-auth mode" },
        { status: 404 },
      );
    },
    signInPath: () => null,
    refreshGroups: async () => {},
    updateProfile: async () => null,
  });
}
