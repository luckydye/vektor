import { env } from "cloudflare:workers";
import type { Database } from "#db/client/connection.ts";
import { spaceIndex } from "#db/schema/spaceIndex.ts";
import {
  forgetSpaceDatabase,
  getAssignedSpaceDatabase,
  getSpaceDatabaseRecord,
} from "#db/spaceIndex.ts";
import type { SpaceDatabase } from "#services/services.ts";

/** A space's database belongs to the Durable Object with the space's name. */
export function createObjectSpaceDatabase(authDb: Database): SpaceDatabase {
  return {
    reconcile: async () => {},

    async locate(spaceId) {
      const record = await getAssignedSpaceDatabase(authDb, spaceId);
      return record && JSON.stringify({ kind: "object", spaceId });
    },

    async allocate(spaceId) {
      const now = new Date();
      const [record] = await authDb
        .insert(spaceIndex)
        .values({
          id: `database_${crypto.randomUUID()}`,
          location: `object:${spaceId}`,
          status: "claimed",
          spaceId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return record;
    },

    async archive(spaceId) {
      await env.SPACES.getByName(spaceId).archive();
      return true;
    },

    async purge(spaceId) {
      const record = await getSpaceDatabaseRecord(authDb, spaceId);
      if (!record) return;
      await env.SPACES.getByName(spaceId).purge();
      await forgetSpaceDatabase(authDb, record.id);
    },
  };
}
