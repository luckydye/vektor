import type { ApiRouteHandler } from "#api/server/types.ts";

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
export const ALL: ApiRouteHandler = (ctx) => {
  const { raw } = ctx.req;
  const { services, requestHeaders, user, session } = ctx.var;
  return services.identity.handle(
    new Request(raw.url, {
      method: raw.method,
      headers: requestHeaders,
      body: raw.body,
      duplex: "half",
      redirect: raw.redirect,
      signal: raw.signal,
    } as RequestInit & { duplex: "half" }),
    { user, session },
  );
};
