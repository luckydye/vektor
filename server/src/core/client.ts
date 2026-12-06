/**
 * The one JS side of the vektor-core addon.
 *
 * Data-layer modules call `invoke`; the addon owns every space query and write.
 * Results are JSON, so timestamps are revived here once instead of at each call
 * site. `Date` arguments are sent as Unix seconds, matching the core's stored
 * timestamps.
 */

import { CorePlatform } from "#core/native/addon.ts";
import type {
  CorePlatform as CorePlatformHandle,
  CoreSpace as CoreSpaceHandle,
} from "#core/native/index.d.ts";
import { config } from "#config";
import { appLogger } from "#observability/logger.ts";

export interface CoreActor {
  userId?: string;
  attribution?: { app: string; onBehalfOf?: { userId?: string; name: string } };
}

let platformLoading: Promise<CorePlatformHandle> | undefined;

function platformOptions(): string {
  const env = config();
  return JSON.stringify({
    dataDir: env.DATA_DIR,
    inMemoryDb: env.IN_MEMORY_DB === "1" || env.IN_MEMORY_DB === "true",
    authSecret: env.AUTH_SECRET,
    maxOpenSpaceDbs: env.MAX_OPEN_SPACE_DBS,
  });
}

export interface CoreChangeEvent {
  spaceId: string;
  changes: unknown[];
}

let changeHandler: ((event: CoreChangeEvent) => void) | undefined;

/** The consumer maps core changes onto realtime topics and after-commit work. */
export function setCoreChangeHandler(handler: (event: CoreChangeEvent) => void): void {
  changeHandler = handler;
}

function onChanges(payload: string): void {
  try {
    const event = JSON.parse(payload) as CoreChangeEvent;
    if (event.changes.length === 0) return;
    changeHandler?.(event);
  } catch (error) {
    appLogger.error("A vektor-core change set could not be delivered", { error });
  }
}

export function corePlatform(): Promise<CorePlatformHandle> {
  const loading =
    platformLoading ??
    CorePlatform.open(onChanges, platformOptions()).catch((error: unknown) => {
      platformLoading = undefined;
      throw error;
    });
  platformLoading = loading;
  return loading;
}

function dateReplacer(_key: string, value: unknown): unknown {
  return value instanceof Date ? Math.floor(value.getTime() / 1000) : value;
}

export function reviveTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveTimestamps);
  if (value === null || typeof value !== "object") return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const revived = reviveTimestamps(entry);
    out[key] =
      /At$/.test(key) && typeof revived === "number" && revived > 0
        ? new Date(revived < 1e11 ? revived * 1000 : revived)
        : revived;
  }
  return out;
}

/** The core handle for one space, bound to the acting user when there is one. */
export async function coreSpace(
  spaceId: string,
  actor?: CoreActor,
): Promise<CoreSpaceHandle> {
  const platform = await corePlatform();
  return platform.space(spaceId, actor ? JSON.stringify(actor) : undefined);
}

/**
 * Run one domain call. `method` is `"<facade>.<verb>"`; `args` matches the core
 * handle method's parameters, camelCase.
 */
export async function invoke<T = unknown>(
  spaceId: string,
  method: string,
  args: Record<string, unknown> = {},
  actor?: CoreActor,
): Promise<T> {
  const space = await coreSpace(spaceId, actor);
  const raw = await space.invoke(method, JSON.stringify(args, dateReplacer));
  return JSON.parse(raw) as T;
}
