import { AsyncLocalStorage } from "node:async_hooks";
import {
  estimateProxyInput,
  InvalidBaseUrlError,
  proxyChatCompletion,
} from "@vektorapp/agent";
import { authenticateJobTokenOrSpaceRole } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import { AIWeeklyLimitError, reserveAITokens } from "#ai/usage.ts";
import {
  errorResponse,
  parseJsonBody,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { requireSpaceHeader } from "#api/tokenSpace.ts";
import { getAIProvider } from "#integrations/aiConfig.ts";
import { providerFetch } from "#integrations/providerFetch.ts";
import { appLogger } from "#observability/logger.ts";
import { SsrfError } from "#utils/ssrf.ts";

/**
 * Proxy a chat completion to the instance's AI provider
 *
 * Takes an OpenAI-shaped completion request and forwards it with instance credentials. The space is named by the `X-Space-Id` header for access control and weekly usage accounting.
 *
 * @tag AI
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireSpaceHeader(context);

      await authenticateJobTokenOrSpaceRole(
        context.var.services,
        context.var.credentials,
        spaceId,
        Permission.VIEWER,
      );

      const provider = getAIProvider();
      const bodyJson = await parseJsonBody(context.req.raw);
      const inputTokens = estimateProxyInput(bodyJson);
      // The response stream settles after the request's own context has ended.
      const settle = AsyncLocalStorage.bind(
        await reserveAITokens(spaceId, inputTokens),
      );

      try {
        const response = await proxyChatCompletion({
          fetch: providerFetch(context.var.services.fetch, provider),
          provider,
          body: bodyJson,
          signal: context.req.raw.signal,
        });
        await logChatCompletionUpstreamFailure(
          provider.provider,
          provider.model,
          response,
        );

        if (!response.ok || !response.body) {
          await settle(0);
          return response;
        }
        let outputCharacters = 0;
        const reader = response.body.getReader();
        const meter = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                await settle(inputTokens + Math.ceil(outputCharacters / 4));
                controller.close();
              } else {
                outputCharacters += value.byteLength;
                controller.enqueue(value);
              }
            } catch (error) {
              await settle(inputTokens + Math.ceil(outputCharacters / 4));
              controller.error(error);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              await settle(inputTokens + Math.ceil(outputCharacters / 4));
            }
          },
        });
        return new Response(meter, {
          status: response.status,
          headers: {
            "Content-Type": response.headers.get("Content-Type") ?? "application/json",
            "Cache-Control": "no-cache",
          },
        });
      } catch (error) {
        await settle(0);
        throw error;
      }
    },
    {
      fallbackMessage: "Proxy request failed",
      onError: (error) => {
        if (error instanceof AIWeeklyLimitError) return errorResponse(error.message, 429);
        appLogger.error("Chat completions proxy failed", {
          error,
        });
        if (error instanceof SsrfError || error instanceof InvalidBaseUrlError) {
          return errorResponse(
            `AI provider base URL is not allowed: ${error.message}. Update VEKTOR_AI_BASE_URL, or start the server with VEKTOR_JOB_FETCH_ALLOW_PRIVATE=1 to reach a private host.`,
            502,
          );
        }
        return errorResponse(
          `Proxy request failed: ${chatCompletionProxyErrorDetail(error)}`,
          500,
        );
      },
    },
  );

function chatCompletionProxyErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  if (error.cause instanceof Error && error.cause.message !== error.message) {
    return `${error.message}: ${error.cause.message}`;
  }

  return error.message;
}

async function logChatCompletionUpstreamFailure(
  provider: string,
  model: string,
  response: Response,
): Promise<void> {
  if (response.ok) {
    return;
  }

  let responseBody: string;
  try {
    responseBody = await response.clone().text();
  } catch (error) {
    responseBody =
      error instanceof Error
        ? `failed to read upstream body: ${error.message}`
        : "failed to read upstream body";
  }

  appLogger.error("Chat completions upstream error", {
    provider,
    model,
    statusCode: response.status,
    contentType: response.headers.get("Content-Type"),
    body: responseBody.slice(0, 2000),
  });
}
