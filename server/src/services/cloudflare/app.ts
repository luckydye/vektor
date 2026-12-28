import { Hono } from "hono";
import { apiRoutes } from "#api/routes.ts";
import { createApiRouter } from "#api/server/router.ts";
import type { ApiBindings } from "#api/server/types.ts";
import { startEventTriggers } from "#chat/eventTriggers.ts";
import { corePlatform } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import { subscribeToSyncEvents } from "#realtime/events.ts";
import { APP_CSP } from "#utils/csp.ts";
import { createProductionSource } from "#web/production.ts";
import { registerWebRoutes } from "#web/routes.ts";
import { createWebRuntime } from "#web/runtime.ts";
import { currentCore } from "./core.ts";
import { createCloudflareServices } from "./index.ts";
import { route } from "./routing.ts";

export const services = createCloudflareServices((url, init) =>
  fetchFromSpace(new Request(url, init)),
);
await corePlatform();
subscribeToSyncEvents(() => currentCore().tick());
startEventTriggers(services);

const app = new Hono<ApiBindings>({ strict: false });
app.onError((error, c) => {
  appLogger.error("Unhandled web request error", {
    method: c.req.method,
    path: c.req.path,
    error,
  });
  return c.text("Internal server error", 500);
});
app.use("*", async (c, next) => {
  await next();
  if (!c.res.headers.has("Content-Security-Policy")) {
    c.header("Content-Security-Policy", APP_CSP);
  }
});
app.use("*", createApiRouter(services, apiRoutes));
registerWebRoutes(app, createWebRuntime(await createProductionSource()));

export async function answer(request: Request): Promise<Response> {
  return app.fetch(request, {
    clientAddress: request.headers.get("cf-connecting-ip"),
  });
}

/** Answers from wherever the space of the request is. */
export function fetchFromSpace(request: Request): Promise<Response> {
  return route(services.authDb, request, answer);
}
