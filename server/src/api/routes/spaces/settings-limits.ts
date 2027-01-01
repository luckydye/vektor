import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { coreTx, invoke } from "#core/client.ts";
import type { QuotaUsage } from "#core/types.ts";
import {
  quotaPreferenceKey,
  type QuotaDefinition,
  type QuotaKey,
} from "#quota/registry.ts";
import { forgetSpaceQuotas, resolveSpaceQuotas } from "#quota/resolver.ts";
import { indexSpacePreferences } from "#spaces/spaces.ts";
import type { Services } from "#services/services.ts";

interface QuotaLimitView {
  key: string;
  title: string;
  description: string;
  scope: string;
  unit: string;
  period: string | null;
  used: number;
  limit: number | null;
  override: number | null;
  maxLimit: number | null;
  source: string;
  editable: boolean;
  periodStart: string | null;
}

async function usageOf(
  spaceId: string,
  definition: QuotaDefinition,
): Promise<QuotaUsage> {
  return invoke(spaceId, "quota.usage", { key: definition.key });
}

async function limitsView(
  services: Pick<Services, "authDb" | "identity">,
  spaceId: string,
): Promise<{ quotas: QuotaLimitView[] }> {
  const { resolutions } = await resolveSpaceQuotas(services, spaceId);
  const quotas: QuotaLimitView[] = [];
  for (const resolution of resolutions) {
    const usage = await usageOf(spaceId, resolution.definition);
    quotas.push({
      key: resolution.key,
      title: resolution.definition.title,
      description: resolution.definition.description,
      scope: resolution.definition.scope,
      unit: resolution.definition.unit,
      period: resolution.definition.period,
      used: usage.used,
      limit: resolution.limit,
      override: resolution.override,
      maxLimit: resolution.maxLimit,
      source: resolution.source,
      editable: resolution.definition.ownerSettable,
      periodStart: usage.periodStart,
    });
  }
  return { quotas };
}

/**
 * Read this space's usage and limits
 *
 * @tag Settings
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );
    return jsonResponse(await limitsView(context.var.services, spaceId));
  }, "Failed to read space limits");

/**
 * Set this space's limits; `null` clears an override
 *
 * @tag Settings
 * @body
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );

    const body = await parseJsonBody<{ limits?: unknown }>(context.req.raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw badRequestResponse("Invalid request body");
    }
    const limits = body.limits;
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
      throw badRequestResponse("limits must be an object");
    }
    const entries = Object.entries(limits as Record<string, unknown>);
    if (entries.length === 0) {
      throw badRequestResponse("limits must contain at least one quota");
    }

    const { resolutions } = await resolveSpaceQuotas(context.var.services, spaceId);
    const byKey = new Map(resolutions.map((resolution) => [resolution.key, resolution]));
    const writes: Array<{ key: QuotaKey; value: string }> = [];
    for (const [key, raw] of entries) {
      const resolution = byKey.get(key as QuotaKey);
      if (!resolution || !resolution.definition.ownerSettable) {
        throw badRequestResponse(`"${key}" is not an editable space quota`);
      }
      if (raw === null) {
        writes.push({ key: resolution.key, value: "" });
        continue;
      }
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
        throw badRequestResponse(`${key} must be a positive integer or null`);
      }
      if (resolution.maxLimit !== null && raw > resolution.maxLimit) {
        throw badRequestResponse(`${key} cannot exceed ${resolution.maxLimit}`);
      }
      writes.push({ key: resolution.key, value: String(raw) });
    }

    await coreTx(spaceId, { userId: user.id }, async (tx) => {
      for (const write of writes) {
        await tx("preferences.set", {
          key: quotaPreferenceKey(write.key),
          value: write.value,
        });
      }
    });
    await indexSpacePreferences(context.var.services, spaceId);
    forgetSpaceQuotas(spaceId);
    return jsonResponse(await limitsView(context.var.services, spaceId));
  }, "Failed to update space limits");
