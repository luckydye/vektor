import type { Context } from "hono";
import type { CallerCredentials } from "#acl/guards.ts";
import type { Platform } from "#platform/platform.ts";

export type ApiBindings = {
  Bindings: {
    clientAddress: string | null;
  };
  Variables: {
    credentials: CallerCredentials;
    params: Record<string, string | undefined>;
    platform: Platform;
    publicEnv: App.Locals["publicEnv"];
    requestHeaders: Headers;
    session: App.Locals["session"];
    user: App.Locals["user"];
  };
};

export type ApiContext = Context<ApiBindings>;

export type ApiRouteHandler = (context: ApiContext) => Response | Promise<Response>;

export type ApiRouteMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS"
  | "ALL";

export type ApiRouteModule = Partial<Record<ApiRouteMethod, ApiRouteHandler>>;

export interface ApiRoute {
  pattern: string;
  module: ApiRouteModule;
}
