/**
 * The one JS side of the vektor-core addon.
 *
 * Data-layer modules call `invoke`; the addon owns every space query and write.
 * Results are JSON, so timestamps are revived here once instead of at each call
 * site. `Date` arguments are sent as Unix seconds, matching the core's stored
 * timestamps.
 */

import { config } from "#config";
import { CorePlatform } from "#core/native/addon.ts";
import type {
  CorePlatform as CorePlatformHandle,
  CoreSpace as CoreSpaceHandle,
} from "#core/native/index.d.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { appLogger } from "#observability/logger.ts";
import { getNativeEmbedding } from "#platform/bun/native.ts";
import { EMBEDDING_MODEL } from "#search/model.ts";
import { isInTransaction } from "#utils/transactionScope.ts";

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
    embeddingModel: EMBEDDING_MODEL,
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
    (async () => {
      let onEmbed: ((texts: string[]) => Promise<number[][]>) | undefined;
      try {
        const embedding = await getNativeEmbedding();
        onEmbed = (texts) => embedding.embed(texts) as Promise<number[][]>;
      } catch {
        // Search ranks by keywords without an embedding runtime.
      }
      return CorePlatform.open(onChanges, platformOptions(), onEmbed);
    })().catch((error: unknown) => {
      platformLoading = undefined;
      throw error;
    });
  platformLoading = loading;
  return loading;
}

/** Release the addon's JS callbacks while the JS environment is still alive. */
export async function shutdownCore(): Promise<void> {
  if (!platformLoading) return;
  try {
    const platform = await platformLoading;
    platform.shutdown();
  } catch {
    // A platform that failed to open has nothing to release.
  }
}

function encodeValue(value: unknown): unknown {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        encodeValue(entry),
      ]),
    );
  }
  return value;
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
export interface CoreCreatedSpace {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  preferences: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

/** Create a space through the core, including its metadata, preferences and owner grant. */
export async function createCoreSpace(input: {
  spaceId: string;
  name: string;
  slug: string;
  location: string;
  actor: CoreActor;
  creatorName?: string | null;
  preferences?: Record<string, string>;
}): Promise<CoreCreatedSpace> {
  const platform = await corePlatform();
  const raw = await platform.createSpace(
    input.spaceId,
    input.name,
    input.slug,
    input.location,
    JSON.stringify(input.actor),
    input.creatorName ?? undefined,
    input.preferences ? JSON.stringify(Object.entries(input.preferences)) : undefined,
  );
  return JSON.parse(raw) as CoreCreatedSpace;
}

export type CoreSpaceTarget = string | SpaceStore;

/** The core handle for one space, using the platform's indexed location when given a store. */
export async function coreSpace(
  target: CoreSpaceTarget,
  actor?: CoreActor,
): Promise<CoreSpaceHandle> {
  const platform = await corePlatform();
  const actorJson = actor ? JSON.stringify(actor) : undefined;
  if (typeof target === "string") return platform.space(target, actorJson);

  // The indexed location lives in the auth database, which a TS transaction
  // must not await. Local spaces resolve through the core's own locator.
  if (isInTransaction()) return platform.space(target.spaceId, actorJson);

  const location = await target.platform.spaceDatabase.coreLocation?.(target.spaceId);
  return location
    ? platform.spaceAt(target.spaceId, location, actorJson)
    : platform.space(target.spaceId, actorJson);
}

/**
 * Run one domain call. `method` is `"<facade>.<verb>"`; `args` matches the core
 * handle method's parameters, camelCase.
 */
function encode(args: Record<string, unknown>): string {
  return JSON.stringify(encodeValue(args));
}

export async function invoke<T = unknown>(
  target: CoreSpaceTarget,
  method: string,
  args: Record<string, unknown> = {},
  actor?: CoreActor,
): Promise<T> {
  const space = await coreSpace(target, actor);
  const raw = await space.invoke(method, encode(args));
  return JSON.parse(raw) as T;
}

/**
 * One core transaction around several calls. Use this where a data-layer
 * function used to compose several statements under `s.tx`; a lone call already
 * opens its own transaction inside the core.
 */
export async function coreTx<T>(
  target: CoreSpaceTarget,
  actor: CoreActor | undefined,
  run: (
    invoke: <R = unknown>(method: string, args?: Record<string, unknown>) => Promise<R>,
  ) => Promise<T>,
): Promise<T> {
  const space = await coreSpace(target, actor);
  let result: T | undefined;
  await space.tx(async (id: number) => {
    result = await run(async <R>(method: string, args: Record<string, unknown> = {}) => {
      const raw = await space.txInvoke(id, method, encode(args));
      return JSON.parse(raw) as R;
    });
  });
  return result as T;
}
