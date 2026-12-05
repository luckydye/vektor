import {
  beginSignIn,
  CALLBACK_PATH,
  completeSignIn,
  SIGN_IN_PATH,
  signOut,
} from "#acl/oidcSession.ts";
import { badRequestResponse, notFoundResponse, withApiErrorHandling } from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { getAuth } from "#auth";
import { isHeadlessAuth } from "#config";

function redirect(location: string, setCookies: string[]): Response {
  const headers = new Headers({ Location: location });
  for (const value of setCookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

/** Only a path on this origin survives as where to land after signing in. */
function sameOriginPath(raw: string | null, base: URL): string {
  if (!raw) return "/";
  const target = new URL(raw, base);
  return target.origin === base.origin ? target.pathname + target.search : "/";
}

/**
 * The auth endpoints of a headless instance: the sign-in round trip through the
 * issuer, and the two better-auth endpoints the frontend's client calls.
 */
async function headlessAuth(ctx: ApiContext): Promise<Response> {
  const url = new URL(ctx.req.url);
  const route = `${ctx.req.method} ${url.pathname}`;

  if (route === `GET ${SIGN_IN_PATH}`) {
    const started = await beginSignIn(
      sameOriginPath(url.searchParams.get("callbackURL"), url),
    );
    return redirect(started.location, [started.setCookie]);
  }

  if (route === `GET ${CALLBACK_PATH}`) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) {
      const reason =
        url.searchParams.get("error_description") ?? url.searchParams.get("error");
      throw badRequestResponse(`Sign-in failed${reason ? `: ${reason}` : ""}`);
    }
    const signedIn = await completeSignIn(ctx.var.platform, ctx.req.raw.headers, {
      code,
      state,
    });
    if (!signedIn) throw badRequestResponse("Sign-in failed: start again from /login");
    return redirect(signedIn.callbackURL, signedIn.setCookies);
  }

  if (route === "GET /api/auth/get-session") {
    const { user, session } = ctx.var;
    return Response.json(user && session ? { user, session } : null);
  }

  if (route === "POST /api/auth/sign-out") {
    const ended = await signOut();
    return Response.json(
      { success: true, ...(ended.url ? { url: ended.url } : {}) },
      { headers: { "Set-Cookie": ended.setCookie } },
    );
  }

  throw notFoundResponse("Auth endpoint");
}

/**
 * Auth endpoint.
 *
 * @method GET
 * @tag Auth
 * @public
 * @param all Auth sub-path.
 * @note The better-auth handler, or with `VEKTOR_AUTH_ISSUER` the headless sign-in through that issuer. Its own endpoints (sign-in, callbacks, session, sign-out) live under this prefix.
 */
/**
 * Auth endpoint.
 *
 * @method POST
 * @tag Auth
 */
export const ALL: ApiRouteHandler = async (ctx) => {
  if (isHeadlessAuth()) return withApiErrorHandling(() => headlessAuth(ctx));

  const { raw } = ctx.req;
  // Rebuild the request so better-auth's rate-limit identity stays pinned to the
  // trusted client IP (carried in requestHeaders) while preserving the original
  // method and streaming body. `new Request(raw, { headers })` drops the body on
  // POSTs under Bun's node-http bridge, which hangs better-auth forever.
  return getAuth(ctx.var.platform).handler(
    new Request(raw.url, {
      method: raw.method,
      headers: ctx.var.requestHeaders,
      body: raw.body,
      duplex: "half",
      redirect: raw.redirect,
      signal: raw.signal,
    } as RequestInit & { duplex: "half" }),
  );
};
