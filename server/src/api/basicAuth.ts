import { type ValidateTokenResult, validateAccessToken } from "#acl/accessTokens.ts";
import { parseJobToken } from "#acl/jobToken.ts";
import type { ApiContext } from "#api/server/types.ts";
import { isActiveSpace } from "#db/spaceIndex.ts";
import type { AccessServices } from "#services/services.ts";

interface BasicAuthToken {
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

async function verifyBasicAuth(
  services: AccessServices,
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

  if (!(await isActiveSpace(services.authDb, spaceId))) return null;

  const job = parseJobToken(token, spaceId);
  if (job) {
    return {
      id: job.userId ?? spaceId,
      email: "noreply@vektor",
      name: "Vektor",
      job: { userId: job.userId },
    };
  }

  const result = await validateAccessToken(services.identity, spaceId, token);
  if (!result) return null;

  const foundUser = await services.identity.users.get(result.token.createdBy);
  if (!foundUser || foundUser.email.toLowerCase() !== email.toLowerCase()) return null;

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
    context.var.services,
    context.req.raw.headers.get("Authorization"),
    spaceId,
  );
}
