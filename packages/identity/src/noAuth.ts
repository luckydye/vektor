import type { IdentityProvider, RequestIdentity } from "./types.ts";

/** Everyone is the same person, without signing in. */
export function createNoAuthProvider(everyoneIs: RequestIdentity): IdentityProvider {
  return {
    prepare: async () => {},
    resolve: async () => everyoneIs,
    async handle(request, { user, session }) {
      const route = `${request.method} ${new URL(request.url).pathname}`;
      if (route === "GET /api/auth/get-session") return Response.json({ user, session });
      return Response.json(
        { error: "There is no sign-in in no-auth mode" },
        { status: 404 },
      );
    },
    signInPath: () => null,
    refreshGroups: async () => {},
  };
}
