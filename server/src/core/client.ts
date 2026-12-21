import { config } from "#config";
import type { CoreMethodMap, CoreMethodName } from "#core/methods.ts";
import { CorePlatform } from "#core/native/addon.ts";
import type {
  CorePlatform as CorePlatformHandle,
  CoreSpace as CoreSpaceHandle,
} from "#core/native/index.d.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { appLogger } from "#observability/logger.ts";
import { trackEmbedding } from "#observability/metrics.ts";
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
  const bucket = env.S3_BUCKET?.trim();
  const s3 = bucket
    ? {
        bucket,
        endpoint: env.S3_ENDPOINT?.trim() || undefined,
        region: env.S3_REGION?.trim() || undefined,
        accessKeyId: env.S3_ACCESS_KEY_ID?.trim() || undefined,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY?.trim() || undefined,
        sessionToken: env.S3_SESSION_TOKEN?.trim() || undefined,
        virtualHostedStyle:
          env.S3_VIRTUAL_HOSTED_STYLE === "1" || env.S3_VIRTUAL_HOSTED_STYLE === "true",
        prefix: env.S3_PREFIX?.trim() || undefined,
      }
    : undefined;
  return JSON.stringify({
    dataDir: env.DATA_DIR,
    inMemoryDb: env.IN_MEMORY_DB === "1" || env.IN_MEMORY_DB === "true",
    authSecret: env.AUTH_SECRET,
    maxOpenSpaceDbs: env.MAX_OPEN_SPACE_DBS,
    jobCacheMaxBytes: env.JOB_CACHE_MAX_BYTES,
    s3,
    embeddingModel: EMBEDDING_MODEL,
  });
}

interface CoreChangeEvent {
  spaceId: string;
  changes: unknown[];
}

let changeHandler: ((event: CoreChangeEvent) => void) | undefined;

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
        onEmbed = (texts) =>
          trackEmbedding(
            texts.length,
            () => embedding.embed(texts) as Promise<number[][]>,
          );
      } catch {}
      return CorePlatform.open(onChanges, platformOptions(), onEmbed);
    })().catch((error: unknown) => {
      platformLoading = undefined;
      throw error;
    });
  platformLoading = loading;
  return loading;
}

export async function shutdownCore(): Promise<void> {
  if (!platformLoading) return;
  try {
    const platform = await platformLoading;
    platform.shutdown();
  } catch {}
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

interface CoreCreatedSpace {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  preferences: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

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

type CoreSpaceTarget = string | SpaceStore;

async function coreSpace(
  target: CoreSpaceTarget,
  actor?: CoreActor,
): Promise<CoreSpaceHandle> {
  const platform = await corePlatform();
  const actorJson = actor ? JSON.stringify(actor) : undefined;
  if (typeof target === "string") return platform.space(target, actorJson);

  if (isInTransaction()) return platform.space(target.spaceId, actorJson);

  const location = await target.platform.spaceDatabase.coreLocation?.(target.spaceId);
  return location
    ? platform.spaceAt(target.spaceId, location, actorJson)
    : platform.space(target.spaceId, actorJson);
}

function encode(args: Record<string, unknown>): string {
  return JSON.stringify(encodeValue(args));
}

export async function invoke<
  R = unknown,
  M extends CoreMethodName = CoreMethodName,
>(
  target: CoreSpaceTarget,
  method: M,
  args: CoreMethodMap[M]["args"] = {} as CoreMethodMap[M]["args"],
  actor?: CoreActor,
): Promise<R> {
  const space = await coreSpace(target, actor);
  const raw = await space.invoke(method, encode(args));
  return JSON.parse(raw) as R;
}

export type CoreTxInvoke = <
  R = unknown,
  M extends CoreMethodName = CoreMethodName,
>(
  method: M,
  args?: CoreMethodMap[M]["args"],
) => Promise<R>;

export async function coreTx<T>(
  target: CoreSpaceTarget,
  actor: CoreActor | undefined,
  run: (invoke: CoreTxInvoke) => Promise<T>,
): Promise<T> {
  const space = await coreSpace(target, actor);
  let result: T | undefined;
  await space.tx(async (id: number) => {
    result = await run(
      async <R, M extends CoreMethodName>(
        method: M,
        args: CoreMethodMap[M]["args"] = {} as CoreMethodMap[M]["args"],
      ) => {
        const raw = await space.txInvoke(id, method, encode(args));
        return JSON.parse(raw) as R;
      },
    );
  });
  return result as T;
}
