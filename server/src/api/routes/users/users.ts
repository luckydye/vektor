import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { getSpaceMemberIds } from "#acl/directory.ts";
import { verifyAccess } from "#acl/guards.ts";
import { isInstanceAdmin } from "#acl/identity.ts";
import {
  GROUP_NAME_PATTERN,
  Permission,
  PUBLIC_GROUP,
  ResourceType,
} from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  notFoundResponse,
  parsePaginationParams,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { getAuthDb } from "#db/client/db.ts";
import { one } from "#db/client/query.ts";
import { user } from "#db/schema/auth.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

const KNOWN_PARAMS = new Set(["id", "spaceId", "limit", "cursor"]);

const REGISTER_DEFAULT_LIMIT = 50;
const REGISTER_MAX_LIMIT = 500;

function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(JSON.stringify({ t: row.createdAt.getTime(), id: row.id })).toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const { t, id } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Number.isInteger(t) && typeof id === "string") {
      return { createdAt: new Date(t), id };
    }
  } catch {}
  throw badRequestResponse("Invalid cursor");
}

function storedGroups(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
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

/**
 * List user profiles the caller may see
 *
 * How much of the user table a caller may see, which is a different answer for
 * an ordinary member than for whoever administers the instance:
 *   - `?id=<userId>`     → single minimal profile (id, name, image)
 *   - `?spaceId=<id>`    → members of a space the caller belongs to, the same
 *                          minimal profiles
 *   - unscoped           → the register: accounts with their email, group claim
 *                          and join date, for an instance admin — and an empty
 *                          one for anyone else. `{ users, limit, nextCursor }`,
 *                          newest first, cursor-paged like every other listing.
 *
 * The scoped forms are deliberately narrow, and stay so: they are what any
 * signed-in account may ask, and an unscoped listing there would dump the table
 * and every address in it. Unscoped is the register, and what makes it
 * answerable is that an instance admin is owner on every space that exists — it
 * shows them nothing they could not read a space at a time. Anyone else gets an
 * empty array, not a refusal: this is a listing of what the caller may see, and
 * for them that is nothing. Inviting people is still done by email through the
 * permissions endpoint; nobody needs the register for that.
 *
 * A parameter this route does not know is a `400`, whichever form it would
 * otherwise have selected: the scopes are how a caller says what it wants, and a
 * misspelled one must not silently become a different question.
 *
 * @tag Users
 * @paginated
 * @query id Read a single profile by user id.
 * @query spaceId Members of a space the caller belongs to.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const caller = requireUser(context);
    const db = getAuthDb(context.var.platform);

    const params = new URL(context.req.url).searchParams;
    for (const name of params.keys()) {
      if (!KNOWN_PARAMS.has(name)) {
        throw badRequestResponse(`Unknown query parameter '${name}'`);
      }
    }

    for (const name of ["id", "spaceId"]) {
      if (params.has(name) && !params.get(name)?.trim()) {
        throw badRequestResponse(`'${name}' must not be empty`);
      }
    }

    const id = params.get("id");
    const spaceId = params.get("spaceId");

    if ((id || spaceId) && (params.has("limit") || params.has("cursor"))) {
      throw badRequestResponse(
        "'limit' and 'cursor' apply only to the unscoped register",
      );
    }

    const profileFields = {
      id: user.id,
      name: user.name,
      image: user.image,
      email: user.email,
    } as const;

    const toPublicProfile = (row: {
      id: string;
      name: string;
      image: string | null;
      email: string;
    }) => ({
      id: row.id,
      name: row.name,
      image: resolveProfileImage(row),
    });

    if (id) {
      const result = await one(
        db.select(profileFields).from(user).where(eq(user.id, id)),
      );
      if (!result) {
        throw notFoundResponse("User");
      }
      return jsonResponse(toPublicProfile(result));
    }

    if (spaceId) {
      await verifyAccess(
        context.var.platform,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        caller.id,
        Permission.VIEWER,
      );

      const memberIds = [...(await getSpaceMemberIds(context.var.platform, spaceId))];
      if (!memberIds.includes(caller.id)) {
        memberIds.push(caller.id);
      }
      if (memberIds.length === 0) {
        return jsonResponse([]);
      }

      const members = await db
        .select(profileFields)
        .from(user)
        .where(inArray(user.id, memberIds));
      return jsonResponse(members.map(toPublicProfile));
    }

    const { limit, cursor } = parsePaginationParams(params, {
      defaultLimit: REGISTER_DEFAULT_LIMIT,
      maxLimit: REGISTER_MAX_LIMIT,
    });

    if (!(await isInstanceAdmin(context.var.platform, caller.id))) {
      return jsonResponse({ users: [], limit, nextCursor: null });
    }

    const pos = cursor ? decodeCursor(cursor) : null;
    const rows = await db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        groups: user.groups,
        createdAt: user.createdAt,
      })
      .from(user)
      .where(
        pos
          ? or(
              lt(user.createdAt, pos.createdAt),
              and(eq(user.createdAt, pos.createdAt), lt(user.id, pos.id)),
            )
          : undefined,
      )
      .orderBy(desc(user.createdAt), desc(user.id))
      .limit(limit + 1);

    const accounts = rows.length > limit ? rows.slice(0, -1) : rows;
    const last = rows.length > limit ? accounts[accounts.length - 1] : undefined;

    return jsonResponse({
      users: accounts.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        image: resolveProfileImage(row),
        groups: storedGroups(row.groups),
        createdAt: row.createdAt,
      })),
      limit,
      nextCursor: last ? encodeCursor(last) : null,
    });
  }, "Failed to list users");
