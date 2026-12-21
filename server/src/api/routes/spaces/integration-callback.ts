import { isAccessDenied } from "#acl/errors.ts";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import {
  exchangeOAuthCode,
  fetchOAuthExternalUser,
  getOAuthClientId,
  getOAuthProviderConfiguration,
  getOAuthRedirectUri,
} from "#integrations/oauthProviders.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { getSpace } from "#spaces/spaces.ts";
import { appendQueryParams, normalizeRedirectPath } from "#utils/url.ts";

function redirectToPath(path: string): Response {
  return new Response(null, { status: 302, headers: { location: path } });
}

function defaultSettingsPath(spaceSlug: string): string {
  return `/${spaceSlug}`;
}

async function resolveFallbackPath(platform: Platform, spaceId: string): Promise<string> {
  const space = await getSpace(platform, spaceId);
  if (!space) {
    return "/";
  }
  return defaultSettingsPath(space.slug);
}

/**
 * OAuth redirect target that completes a connection
 *
 * @tag Integrations
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const providerParam = requireParam(context.var.params, "provider");

    const user = requireUser(context);
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const fallbackPath = await resolveFallbackPath(context.var.platform, spaceId);

    const redirectWithResult = (
      params: Record<string, string>,
      overridePath?: string | null,
    ): Response => {
      const path = normalizeRedirectPath(overridePath || undefined) || fallbackPath;
      return redirectToPath(appendQueryParams(path, params));
    };

    try {
      const url = new URL(context.req.raw.url);
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const oauthError = url.searchParams.get("error");
      const oauthErrorDescription = url.searchParams.get("error_description");

      if (oauthError) {
        return redirectWithResult({
          integration: providerParam,
          status: "error",
          message: oauthErrorDescription || oauthError,
        });
      }

      if (!code || !state) {
        return redirectWithResult({
          integration: providerParam,
          status: "error",
          message: "Missing OAuth callback parameters",
        });
      }
      const store = { platform: context.var.platform, spaceId };

      const statePayload = await invoke(store, "oauth.consumeState", {
        userId: user.id,
        provider: providerParam,
        state,
      });

      if (!statePayload) {
        return redirectWithResult({
          integration: providerParam,
          status: "error",
          message: "OAuth state is invalid or expired",
        });
      }

      const configured = await getOAuthProviderConfiguration(
        context.var.platform,
        spaceId,
        providerParam,
      );
      if (!configured) {
        return badRequestResponse("Unsupported integration provider");
      }
      if (!configured.configured) {
        return redirectWithResult(
          {
            integration: providerParam,
            status: "error",
            message: `Provider is not configured: missing ${configured.missing.join(", ")}`,
          },
          statePayload.redirectTo,
        );
      }

      const existing = await invoke(store, "oauth.get", {
        userId: user.id,
        provider: providerParam,
      });
      const clientId = configured.config.registration
        ? (url.searchParams.get("client_id") ?? existing?.clientId ?? null)
        : null;
      if (
        configured.config.registration &&
        (!clientId || clientId === configured.config.clientId)
      ) {
        throw new Error(`${configured.config.label} did not register a client`);
      }

      const tokenSet = await exchangeOAuthCode({
        fetch: context.var.platform.fetch,
        providerConfig: configured.config,
        clientId: getOAuthClientId(configured.config, { clientId }),
        code,
        codeVerifier: statePayload.codeVerifier,
        redirectUri: getOAuthRedirectUri(spaceId, configured.config),
      });

      const externalUser = await fetchOAuthExternalUser(
        context.var.platform.fetch,
        configured.config,
        tokenSet,
      );

      await invoke(store, "oauth.upsert", {
        userId: user.id,
        provider: providerParam,
        externalAccountId: externalUser.accountId,
        externalUsername: externalUser.username,
        instanceUrl: configured.config.instanceUrl,
        clientId,
        tokenSet,
      });

      return redirectWithResult(
        {
          integration: providerParam,
          status: "connected",
        },
        statePayload.redirectTo,
      );
    } catch (error) {
      if (isAccessDenied(error) || error instanceof Response) throw error;

      appLogger.error("OAuth integration callback error", { error });
      const message = error instanceof Error ? error.message : "OAuth callback failed";
      return redirectWithResult({
        integration: providerParam,
        status: "error",
        message,
      });
    }
  }, "OAuth callback failed");
