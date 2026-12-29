import type { Services } from "#services/services.ts";
import { spaceSlugOfHost, spaceUrl, withSpaceInPath } from "#utils/spaceAddress.ts";
import "./canvas/platform-node.ts";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { shutdownCore } from "#core/client.ts";
import { createEmbeddedClientAssetMiddleware } from "#services/bun/clientAssets.ts";
import { createBunServices } from "#services/bun/index.ts";
import { attachNodeWebSocketServer } from "#services/bun/nodeServer.ts";
import { attachRealtimeWebSocketServer } from "#services/bun/realtimeServer.ts";
import { stopSerializationPool } from "#services/bun/serializationPool.ts";
import { adoptSpace, purgeExpiredSpaces } from "#spaces/spaces.ts";
import { prepareSpace, startSpace } from "#spaces/startup.ts";
import { stopAgent } from "./agent/agent.ts";
import { apiRoutes } from "./api/routes.ts";
import { sendWebResponse } from "./api/server/response.ts";
import { createApiRouter, isApiPath } from "./api/server/router.ts";
import type { ApiBindings } from "./api/server/types.ts";
import { startEventTriggers, stopEventTriggers } from "./chat/eventTriggers.ts";
import { config, isTrustProxyEnabled } from "./config.ts";
import { initializeDatabases } from "./db/client/db.ts";
import { listActiveSpaceIds } from "./db/spaceIndex.ts";
import { startDiscordBots, stopDiscordBots } from "./integrations/discordBot.ts";
import { renderPrometheusMetrics } from "./metrics.ts";
import { isEmailDeliveryAvailable } from "./notifications/email.ts";
import { startErrorReporting } from "./observability/errorReport.ts";
import { appLogger } from "./observability/logger.ts";
import {
  abortHttpRequest,
  bindHttpRequest,
  finishHttpRequest,
  type HttpRequestMetric,
  METRICS_CONTENT_TYPE,
  setHttpRoute,
  startHttpRequest,
  startMetricsMonitor,
} from "./observability/metrics.ts";
import {
  CANVAS_SWEEP_INTERVAL_MS,
  canvasRoomSweep,
  flushAllCanvasRooms,
} from "./realtime/canvasRooms.ts";
import { startYRoomSweep } from "./realtime/yjsRooms.ts";
import { APP_CSP } from "./utils/csp.ts";
import { every } from "./utils/every.ts";
import type { DevWeb } from "./web/dev.ts";
import { registerWebRoutes } from "./web/routes.ts";
import { createWebRuntime } from "./web/runtime.ts";

function buildHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function requestUrl(req: IncomingMessage): string {
  const spaceSlug = spaceSlugOfHost(req.headers.host);
  if (spaceSlug)
    return withSpaceInPath(new URL(spaceUrl(spaceSlug, req.url ?? "/"))).href;

  const site = config().SITE_URL;
  if (site) {
    try {
      return `${new URL(site).origin}${req.url ?? "/"}`;
    } catch {}
  }

  const socketEncrypted = (req.socket as { encrypted?: boolean })?.encrypted;
  const forwardedProto = isTrustProxyEnabled()
    ? req.headers["x-forwarded-proto"]
    : undefined;
  const proto =
    (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)
      ?.split(",")[0]
      ?.trim() || (socketEncrypted ? "https" : "http");
  const host = req.headers.host ?? "localhost";
  return `${proto}://${host}${req.url ?? "/"}`;
}

function createHonoRequest(req: IncomingMessage): Request {
  const method = (req.method ?? "GET").toUpperCase();
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: buildHeaders(req),
  };

  if (method !== "GET" && method !== "HEAD") {
    // Bun reads a bare IncomingMessage without backpressure, holding whole uploads in memory.
    init.body = Readable.toWeb(req) as unknown as BodyInit;
    init.duplex = "half";
  }

  return new Request(requestUrl(req), init);
}

const VITE_MODULE_PATH = /^\/(?:src|node_modules|@id|@fs|@vite)\//;

/** Tells the program that runs a `--supervised` server on its stdout that it takes requests. */
const READY_LINE = "vektor: ready";

const SPACE_RETENTION_SWEEP_MS = 60 * 60 * 1000;

function purgeExpiredSpacesLogged(
  services: Pick<Services, "authDb" | "spaceDatabase">,
): void {
  void purgeExpiredSpaces(services, new Date()).then(
    (purged) => {
      if (purged.length > 0) {
        appLogger.info("Reclaimed deleted spaces", { spaces: purged.length });
      }
    },
    (error) => appLogger.error("Space retention sweep failed", { error }),
  );
}

function logRequest(
  req: IncomingMessage,
  res: ServerResponse,
  metric: HttpRequestMetric,
): void {
  const startTime = Date.now();
  const request = {
    method: req.method,
    host: req.headers.host,
    path: new URL(req.url ?? "/", "http://localhost").pathname,
  };
  // "close" fires exactly once per response, after "finish" when it completed.
  res.once("close", () => {
    if (res.writableFinished) finishHttpRequest(metric, res.statusCode);
    else abortHttpRequest();
  });
  appLogger.info("HTTP request", { ...request, time: new Date(startTime).toString() });

  res.on("finish", () => {
    const attributes = {
      ...request,
      statusCode: res.statusCode,
      durationMs: Date.now() - startTime,
    };
    if (res.statusCode >= 500) {
      appLogger.error("HTTP response", attributes);
      return;
    }
    if (res.statusCode >= 400) {
      appLogger.warn("HTTP response", attributes);
      return;
    }
    appLogger.info("HTTP response", attributes);
  });

  res.on("close", () => {
    if (res.writableEnded) return;
    appLogger.warn("HTTP connection closed before response completed", request);
  });
}

function isBenignConnectionError(reason: unknown): boolean {
  if (typeof reason !== "object" || reason === null) {
    return false;
  }
  const code = (reason as { code?: unknown }).code;
  const message = (reason as { message?: unknown }).message;
  return (
    code === "ECONNRESET" ||
    code === "ECONNABORTED" ||
    code === "EPIPE" ||
    message === "aborted"
  );
}

export async function startServer(services: Services): Promise<void> {
  startErrorReporting();

  const app = new Hono<ApiBindings>({ strict: false });

  app.onError((error, c) => {
    appLogger.error("Unhandled web request error", {
      method: c.req.method,
      path: c.req.path,
      error,
    });
    return c.text("Internal server error", 500);
  });

  app.use("*", compress());

  await initializeDatabases(services);

  const interruptedTurns = new Map<string, string[]>();
  for (const spaceId of await listActiveSpaceIds(services.authDb)) {
    await adoptSpace(services, spaceId);
    interruptedTurns.set(spaceId, await prepareSpace(spaceId));
  }

  const generateOpenApiScript = join(import.meta.dir, "../scripts/generate-openapi.ts");
  if (existsSync(generateOpenApiScript)) {
    const { generateOpenApiModule } = await import(generateOpenApiScript);
    await generateOpenApiModule();
  }

  app.get("/metrics", async (c) => {
    setHttpRoute(c.req.raw, "/metrics");
    return c.body(await renderPrometheusMetrics(services), 200, {
      "Content-Type": METRICS_CONTENT_TYPE,
    });
  });

  app.use(
    "*",
    createApiRouter(
      services,
      services.git ? [...apiRoutes, ...services.git.routes] : apiRoutes,
    ),
  );

  const apiOnly = config().API_ONLY === "1" || config().API_ONLY === "true";

  let devWeb: DevWeb | undefined;

  if (!apiOnly) {
    if (import.meta.env.DEV) {
      const { startDevWeb } = await import("./web/dev.ts");
      devWeb = await startDevWeb();
      registerWebRoutes(app, createWebRuntime(devWeb.source));
    } else {
      const { embeddedClientAssets } = await import("#generated/client-assets.ts");
      app.use("*", createEmbeddedClientAssetMiddleware(embeddedClientAssets));
      const { createProductionSource } = await import("./web/production.ts");
      registerWebRoutes(app, createWebRuntime(await createProductionSource()));
    }
  } else {
    appLogger.info("Starting in API-only mode (web frontend disabled)");
  }

  const runtimeArgv = globalThis.process?.argv ?? [];
  const portArgIndex = runtimeArgv.indexOf("--port");
  const portArg =
    portArgIndex >= 0
      ? runtimeArgv[portArgIndex + 1]
      : runtimeArgv.find((arg) => arg.startsWith("--port="))?.slice("--port=".length);
  const port = Number.parseInt(portArg ?? "8080", 10);
  const host = config().SERVER_HOST ?? "0.0.0.0";
  const supervised = runtimeArgv.includes("--supervised");
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Security-Policy", APP_CSP);
    const metric = startHttpRequest((req.method ?? "GET").toUpperCase());
    logRequest(req, res, metric);
    try {
      const request = createHonoRequest(req);
      bindHttpRequest(request, metric);
      const response = await app.fetch(request, {
        clientAddress: req.socket.remoteAddress ?? null,
      });

      if (!res.writableEnded) {
        await sendWebResponse(res, response);
      }
    } catch (error) {
      appLogger.error("Unhandled HTTP server error", { error });
      if (!res.headersSent && !res.writableEnded) {
        await sendWebResponse(
          res,
          Response.json({ error: "Internal server error" }, { status: 500 }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
  const server = createServer((req, res) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      void handleRequest(req, res);
      return;
    }
    if (!devWeb || (isApiPath(pathname) && !VITE_MODULE_PATH.test(pathname))) {
      void handleRequest(req, res);
      return;
    }
    devWeb.middleware(req, res, (error?: unknown) => {
      if (error) {
        appLogger.error("Dev server middleware failed", { error });
        if (!res.headersSent) res.statusCode = 500;
        res.end();
        return;
      }
      void handleRequest(req, res);
    });
  });

  const realtimeWebSocketServer = attachRealtimeWebSocketServer(services, server);
  const nodeWebSocketServer = attachNodeWebSocketServer(services, server);

  server.listen(port, host, () => {
    appLogger.info("Server listening", { host, port });
    if (supervised) process.stdout.write(`${READY_LINE}\n`);
    for (const [spaceId, sessionIds] of interruptedTurns) {
      startSpace(services, spaceId, sessionIds);
    }
  });

  if (!isEmailDeliveryAvailable(services.mailer)) {
    appLogger.warn(
      "Email notification delivery is disabled; configure VEKTOR_EMAIL_FROM and VEKTOR_SMTP_HOST",
    );
  }
  startDiscordBots(services);
  startEventTriggers(services);
  const stopMetricsMonitor = startMetricsMonitor();
  const stopYRoomSweep = startYRoomSweep();
  const sweepCanvasRooms = canvasRoomSweep();
  const stopCanvasRoomSweep = every(CANVAS_SWEEP_INTERVAL_MS, () => sweepCanvasRooms());
  purgeExpiredSpacesLogged(services);
  const stopRetentionSweep = every(SPACE_RETENTION_SWEEP_MS, () =>
    purgeExpiredSpacesLogged(services),
  );

  let isShuttingDown = false;
  let forcedShutdownTimer: ReturnType<typeof setTimeout> | undefined;

  async function shutdown(reason: string, exitCode = 0) {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;

    appLogger.info("Shutdown initiated", { reason, exitCode });

    stopMetricsMonitor();
    stopYRoomSweep();
    stopCanvasRoomSweep();
    stopRetentionSweep();
    stopDiscordBots();
    stopEventTriggers();
    stopSerializationPool();
    stopAgent(services);

    forcedShutdownTimer = setTimeout(() => {
      appLogger.error("Forced shutdown timeout reached", { reason, timeoutMs: 10_000 });
      process.exit(1);
    }, 10_000);
    forcedShutdownTimer.unref();

    if (devWeb) {
      await devWeb.stop();
    }

    try {
      realtimeWebSocketServer.close();
      nodeWebSocketServer.close();
      await shutdownCore();
      await flushAllCanvasRooms();

      await new Promise<void>((resolve, reject) => {
        server.close((error: unknown) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });

      if (forcedShutdownTimer) {
        clearTimeout(forcedShutdownTimer);
      }
      appLogger.info("Shutdown completed", { reason });
      await appLogger.flush();
      process.exit(exitCode);
    } catch (error) {
      appLogger.error("Shutdown failed", { reason, error });
      await appLogger.flush();
      process.exit(1);
    }
  }

  process.once("SIGINT", () => {
    void shutdown("SIGINT", 0);
  });

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM", 0);
  });

  if (supervised) {
    process.stdin.once("end", () => {
      void shutdown("supervisor gone", 0);
    });
    process.stdin.resume();
  }

  process.on("uncaughtException", (error) => {
    if (isBenignConnectionError(error)) {
      appLogger.warn("Ignoring benign connection error (uncaughtException)", { error });
      return;
    }
    appLogger.error("Uncaught exception", { error });
    void shutdown("uncaughtException", 1);
  });

  process.on("unhandledRejection", (reason) => {
    if (isBenignConnectionError(reason)) {
      appLogger.warn("Ignoring benign connection error (unhandledRejection)", { reason });
      return;
    }
    appLogger.error("Unhandled rejection", { reason });
    void shutdown("unhandledRejection", 1);
  });
}

if (import.meta.main) {
  startErrorReporting();
  try {
    await startServer(createBunServices());
  } catch (error) {
    appLogger.error("Server failed to start", { error });
    await appLogger.flush();
    process.exit(1);
  }
}
