import { eq } from "drizzle-orm";
import type { ApiContext } from "#api/server/types.ts";
import { isNoAuthMode, LOCAL_USER, LOCAL_USER_ID } from "#config";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import { getAuthDb } from "#db/client/db.ts";
import { one } from "#db/client/query.ts";
import { openSpaceStore } from "#db/client/store.ts";
import { user } from "#db/schema/auth.ts";
import { type ValidateTokenResult, validateAccessToken } from "#db/space/accessTokens.ts";
import { parseJobToken } from "#jobs/jobToken.ts";
import type { Platform } from "#platform/platform.ts";

export interface BasicAuthToken {
  spaceId: string;
  result: ValidateTokenResult;
}

export interface BasicAuthUser {
  id: string;
  email: string;
  name: string;
  token?: BasicAuthToken;
  job?: { userId: string | null };
}

export async function verifyBasicAuth(
  platform: Platform,
  authHeader: string | null,
  spaceId: string,
): Promise<BasicAuthUser | null> {
  if (!authHeader?.startsWith("Basic ")) return null;

  let decoded: string;
  try {
    decoded = atob(authHeader.slice(6));
  } catch {
    return null;
  }

  const colonIdx = decoded.indexOf(":");
  if (colonIdx === -1) return null;

  const email = decoded.slice(0, colonIdx);
  const token = decoded.slice(colonIdx + 1);

  if (isNoAuthMode() && email === LOCAL_USER.email) {
    return { id: LOCAL_USER_ID, email: LOCAL_USER.email, name: LOCAL_USER.name };
  }

  if (!(await isActiveSpace(platform, spaceId))) return null;

  const job = parseJobToken(token, spaceId);
  if (job) {
    return {
      id: job.userId ?? spaceId,
      email: "noreply@vektor",
      name: "Vektor",
      job: { userId: job.userId },
    };
  }

  const authDb = getAuthDb(platform);
  const foundUser = await one(authDb.select().from(user).where(eq(user.email, email)));
  if (!foundUser) return null;

  const result = await validateAccessToken(
    await openSpaceStore(platform, spaceId),
    token,
  );
  if (!result || result.token.createdBy !== foundUser.id) return null;

  return {
    id: foundUser.id,
    email: foundUser.email,
    name: foundUser.name,
    token: { spaceId, result },
  };
}

export async function verifyBasicAuthUser(
  context: ApiContext,
  spaceId: string,
): Promise<BasicAuthUser | null> {
  const sessionUser = context.var.user;
  if (sessionUser) {
    return { id: sessionUser.id, email: sessionUser.email, name: sessionUser.name };
  }
  return verifyBasicAuth(
    context.var.platform,
    context.req.raw.headers.get("Authorization"),
    spaceId,
  );
}
