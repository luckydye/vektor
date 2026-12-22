import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectObject, expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const integrationApiRequest: VektorTool = {
  name: "integration_api_request",
  description:
    "Call a connected integration's API using the current user's OAuth token. " +
    "Returns {ok, status, statusText, headers, body}; upstream errors are not raised, so check ok and status.",
  inputSchema: (config) => ({
    type: "object",
    properties: {
      provider: { type: "string", enum: config.connectedProviders },
      method: {
        type: "string",
        enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        description: "Default GET.",
      },
      path: {
        type: "string",
        description:
          "Path relative to the provider's API base path, with any query string.",
      },
      headers: {
        type: "object",
        description: "Only Accept and Content-Type are forwarded.",
      },
      body: {
        type: "string",
        description: "Request body; ignored for GET and DELETE.",
      },
    },
    required: ["provider", "path"],
  }),
  available: (config) => (config.connectedProviders ?? []).length > 0,
  async run(args, config) {
    const provider = expectString(args, "provider");
    const response = await spaceRequest<{
      headers: Record<string, string>;
      body: string;
    }>(config, `/integrations/${encodeURIComponent(provider)}/proxy`, {
      method: "POST",
      body: {
        method: expectString(args, "method", { optional: true }),
        path: expectString(args, "path"),
        headers: expectObject(args, "headers", { optional: true }),
        body: expectString(args, "body", { optional: true }),
      },
    });
    const isJson = response.headers["content-type"]?.includes("json") && response.body;
    return isJson ? { ...response, body: JSON.parse(response.body) } : response;
  },
};
