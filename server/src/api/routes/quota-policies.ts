import { timingSafeEqual } from "node:crypto";
import { isInstanceAdmin } from "#acl/identity.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  unauthorizedResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { config } from "#config";
import {
  listQuotaPolicies,
  parsePolicyScope,
  QuotaPolicyValidationError,
} from "#quota/policy.ts";

function matchesAdminToken(authorization: string | undefined): boolean {
  const configured = config().ADMIN_TOKEN?.trim();
  if (!configured || !authorization) return false;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(configured, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export async function requirePolicyAdmin(context: ApiContext): Promise<void> {
  if (matchesAdminToken(context.req.header("authorization"))) {
    return;
  }
  const user = context.var.user;
  if (!user) {
    throw unauthorizedResponse();
  }
  if (!(await isInstanceAdmin(context.var.services.identity, user.id))) {
    throw forbiddenResponse("Instance administrator access required");
  }
}

/**
 * List configured quota policies
 *
 * @tag Admin
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      await requirePolicyAdmin(context);
      const url = new URL(context.req.url);
      const rawScope = url.searchParams.get("scope");
      const subjectId = url.searchParams.get("subjectId") ?? undefined;
      const scope = rawScope ? parsePolicyScope(rawScope) : undefined;
      const policies = await listQuotaPolicies(context.var.services.authDb, {
        scope,
        subjectId,
      });
      return jsonResponse({ policies });
    },
    {
      fallbackMessage: "Failed to list quota policies",
      onError(error) {
        if (error instanceof QuotaPolicyValidationError) {
          return badRequestResponse(error.message);
        }
        return undefined;
      },
    },
  );
