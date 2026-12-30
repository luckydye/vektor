import { and, desc, eq, like, lt, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { GROUP_NAME_PATTERN, PUBLIC_GROUP } from "./groups.ts";
import { user } from "./schema.ts";
import type { Database, UserAccount, UserDirectory } from "./types.ts";

/** D1 takes 100 parameters in a statement, and each group is one. */
const GROUPS_PER_QUERY = 50;

/** An `IN` whose list is one parameter, however long it is. */
function inList(column: SQLWrapper, values: string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

function parseGroups(stored: string | null): string[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (group): group is string =>
        typeof group === "string" &&
        group !== PUBLIC_GROUP &&
        GROUP_NAME_PATTERN.test(group),
    );
  } catch {
    return [];
  }
}

function toAccount(row: typeof user.$inferSelect): UserAccount {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    image: row.image,
    groups: parseGroups(row.groups),
    createdAt: row.createdAt,
  };
}

export function createUserDirectory(db: () => Database): UserDirectory {
  return {
    async get(userId) {
      const [row] = await db()
        .select()
        .from(user)
        .where(eq(user.id, userId))
        .$withCache();
      return row ? toAccount(row) : null;
    },

    async getMany(userIds) {
      if (userIds.length === 0) return [];
      const rows = await db()
        .select()
        .from(user)
        .where(inList(user.id, [...userIds]))
        .$withCache();
      return rows.map(toAccount);
    },

    async update(userId, patch) {
      const changes: Partial<typeof user.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (patch.name !== undefined) changes.name = patch.name;
      if (patch.image !== undefined) changes.image = patch.image;

      const [row] = await db()
        .update(user)
        .set(changes)
        .where(eq(user.id, userId))
        .returning();
      return row ? toAccount(row) : null;
    },

    async idsByEmail(emails) {
      if (emails.length === 0) return [];
      const normalized = emails.map((email) => email.trim().toLowerCase());
      const rows = await db()
        .select({ id: user.id })
        .from(user)
        .where(inList(sql`lower(${user.email})`, normalized));
      return rows.map(({ id }) => id);
    },

    async inGroups(groupIds) {
      if (groupIds.length === 0) return [];
      const rows = new Map<string, typeof user.$inferSelect>();
      for (let start = 0; start < groupIds.length; start += GROUPS_PER_QUERY) {
        const some = groupIds.slice(start, start + GROUPS_PER_QUERY);
        const found = await db()
          .select()
          .from(user)
          .where(or(...some.map((groupId) => like(user.groups, `%"${groupId}"%`))))
          .$withCache();
        for (const row of found) rows.set(row.id, row);
      }
      const wanted = new Set(groupIds);
      return [...rows.values()]
        .map(toAccount)
        .map((account) => ({
          ...account,
          groups: account.groups.filter((group) => wanted.has(group)),
        }))
        .filter((account) => account.groups.length > 0);
    },

    async list(limit, after) {
      const rows = await db()
        .select()
        .from(user)
        .where(
          after
            ? or(
                lt(user.createdAt, after.createdAt),
                and(eq(user.createdAt, after.createdAt), lt(user.id, after.id)),
              )
            : undefined,
        )
        .orderBy(desc(user.createdAt), desc(user.id))
        .limit(limit);
      return rows.map(toAccount);
    },

    async count() {
      const [row] = await db().select({ total: sql<number>`count(*)` }).from(user);
      return row?.total ?? 0;
    },
  };
}
