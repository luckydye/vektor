import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import {
  deleteQuotaPolicies,
  parsePolicyScope,
  QuotaPolicyValidationError,
  setQuotaPolicies,
  validatePolicyLimits,
  validatePolicySubject,
} from "#quota/policy.ts";
import { quotaDefinition } from "#quota/registry.ts";
import { requirePolicyAdmin } from "./quota-policies.ts";

/**
 * Replace or update quota policies for a group or user
 *
 * @tag Admin
 * @body
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      await requirePolicyAdmin(context);
      const scope = parsePolicyScope(requireParam(context.var.params, "scope"));
      const subjectId = validatePolicySubject(
        scope,
        decodeURIComponent(requireParam(context.var.params, "subjectId")),
      );
      const body = await parseJsonBody<{ limits?: unknown; replace?: unknown }>(
        context.req.raw,
      );
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw badRequestResponse("Invalid request body");
      }
      if (body.replace !== undefined && typeof body.replace !== "boolean") {
        throw badRequestResponse("replace must be a boolean");
      }
      const limits = validatePolicyLimits(body.limits);
      const policies = await setQuotaPolicies(context.var.services.authDb, {
        scope,
        subjectId,
        limits,
        replace: body.replace ?? true,
      });
      return jsonResponse({ policies });
    },
    {
      fallbackMessage: "Failed to update quota policies",
      onError(error) {
        if (error instanceof QuotaPolicyValidationError) {
          return badRequestResponse(error.message);
        }
        return undefined;
      },
    },
  );

/**
 * Delete quota policies for a group or user
 *
 * @tag Admin
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      await requirePolicyAdmin(context);
      const scope = parsePolicyScope(requireParam(context.var.params, "scope"));
      const subjectId = validatePolicySubject(
        scope,
        decodeURIComponent(requireParam(context.var.params, "subjectId")),
      );
      const url = new URL(context.req.url);
      const rawKey = url.searchParams.get("key");
      let quotaKey: ReturnType<typeof quotaDefinition> | undefined;
      if (rawKey) {
        quotaKey = quotaDefinition(rawKey);
        if (!quotaKey) {
          throw badRequestResponse(`Unknown quota key "${rawKey}"`);
        }
      }
      await deleteQuotaPolicies(context.var.services.authDb, {
        scope,
        subjectId,
        quotaKey: quotaKey?.key,
      });
      return jsonResponse({ ok: true });
    },
    {
      fallbackMessage: "Failed to delete quota policies",
      onError(error) {
        if (error instanceof QuotaPolicyValidationError) {
          return badRequestResponse(error.message);
        }
        return undefined;
      },
    },
  );
