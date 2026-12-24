import { Hono } from "hono";
import { apiRoutes } from "#api/routes.ts";
import { createApiRouter } from "#api/server/router.ts";
import type { ApiBindings } from "#api/server/types.ts";
import { corePlatform } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import { createCloudflareServices } from "./index.ts";

export const services = createCloudflareServices();
await corePlatform();

const app = new Hono<ApiBindings>({ strict: false });
app.onError((error, c) => {
  appLogger.error("Unhandled web request error", {
    method: c.req.method,
    path: c.req.path,
    error,
  });
  return c.text("Internal server error", 500);
});
app.use("*", createApiRouter(services, apiRoutes));

export async function answer(request: Request): Promise<Response> {
  return app.fetch(request, {
    clientAddress: request.headers.get("cf-connecting-ip"),
  });
}
