import { getUsersInSharedGroups } from "#acl/directory.ts";
import { jsonResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

const MAX_SUGGESTIONS = 20;

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const caller = requireUser(context);

    const query = new URL(context.req.url).searchParams.get("q")?.trim().toLowerCase();

    const peers = await getUsersInSharedGroups(context.var.platform, caller.id);

    const filtered = query
      ? peers.filter(
          (peer) =>
            peer.name.toLowerCase().includes(query) ||
            peer.email.toLowerCase().includes(query),
        )
      : peers;

    return jsonResponse(filtered.slice(0, MAX_SUGGESTIONS));
  }, "Failed to load invite suggestions");
