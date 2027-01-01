import { config } from "#config";
import {
  type CoreArgs,
  type CoreMethodName,
  type CoreResult,
  coreMethods,
} from "#core/methods.ts";
import { CorePlatform } from "#core/native/addon.ts";
import type {
  CorePlatform as CorePlatformHandle,
  CoreSpace as CoreSpaceHandle,
} from "#core/native/index.d.ts";
import { appLogger } from "#observability/logger.ts";

export interface CoreActor {
  userId?: string;
  attribution?: { app: string; onBehalfOf?: { userId?: string; name: string } };
}

export type SpaceQuotaLimits = Record<string, number | null>;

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
  });
}

export interface CoreChangeEvent {
  spaceId: string;
  changes: unknown[];
}

/** What core needs from the server around it. */
export interface CoreHost {
  /** Where a space's database is, as location JSON; null when it has none. */
  locateSpace(spaceId: string): Promise<string | null>;
  onChanges(event: CoreChangeEvent): void;
  resolveSpaceLimits(spaceId: string): Promise<SpaceQuotaLimits | null>;
}

let connectedHost: CoreHost | undefined;

/** Has to happen before anything uses core. */
export function connectCore(host: CoreHost): void {
  connectedHost = host;
}

function coreHost(): CoreHost {
  if (!connectedHost) throw new Error("connectCore was not called before using core");
  return connectedHost;
}

async function locateSpace(spaceId: string): Promise<string | null> {
  return coreHost().locateSpace(spaceId);
}

function onChanges(payload: string): void {
  try {
    const event = JSON.parse(payload) as CoreChangeEvent;
    if (event.changes.length === 0) return;
    coreHost().onChanges(event);
  } catch (error) {
    appLogger.error("A vektor-core change set could not be delivered", { error });
  }
}

export async function corePlatform(): Promise<CorePlatformHandle> {
  coreHost();
  const loading =
    platformLoading ??
    CorePlatform.open(locateSpace, onChanges, platformOptions()).catch(
      (error: unknown) => {
        platformLoading = undefined;
        throw error;
      },
    );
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

type CoreSpaceTarget = string | { readonly spaceId: string };

function targetId(target: CoreSpaceTarget): string {
  return typeof target === "string" ? target : target.spaceId;
}

async function resolveLimits(spaceId: string): Promise<SpaceQuotaLimits | null> {
  return coreHost().resolveSpaceLimits(spaceId);
}

async function openSpace(
  spaceId: string,
  actor: CoreActor | undefined,
  limits: SpaceQuotaLimits | null,
): Promise<CoreSpaceHandle> {
  const platform = await corePlatform();
  return platform.space(
    spaceId,
    actor ? JSON.stringify(actor) : undefined,
    limits ? JSON.stringify(limits) : undefined,
  );
}

export async function coreSpace(
  target: CoreSpaceTarget,
  actor?: CoreActor,
): Promise<CoreSpaceHandle> {
  const spaceId = targetId(target);
  const limits = await resolveLimits(spaceId);
  return openSpace(spaceId, actor, limits);
}

const QUOTA_CHECKED_METHODS: ReadonlySet<CoreMethodName> = new Set([
  "documents.create",
  "documents.createUnique",
  "extensions.applyDraft",
  "extensions.create",
  "quota.reserve",
  "quota.usage",
  "revisions.create",
  "revisions.restore",
  "runs.create",
  "runs.drainLogs",
  "runs.finalize",
  "runs.log",
  "series.ingest",
]);

type Args<M extends CoreMethodName> =
  Record<never, never> extends CoreArgs<M> ? [args?: CoreArgs<M>] : [args: CoreArgs<M>];

async function call<M extends CoreMethodName>(
  method: M,
  args: CoreArgs<M> | undefined,
  send: (method: string, args: string) => Promise<string>,
): Promise<CoreResult<M>> {
  const raw = JSON.parse(await send(method, JSON.stringify(encodeValue(args ?? {}))));
  return coreMethods[method].decode(raw) as CoreResult<M>;
}

/** Runs a core method; an actor needs the arguments spelled out, even when they are empty. */
export async function invoke<M extends CoreMethodName>(
  target: CoreSpaceTarget,
  method: M,
  ...rest: Args<M> | [args: CoreArgs<M>, actor: CoreActor | undefined]
): Promise<CoreResult<M>> {
  const [args, actor] = rest as [CoreArgs<M>?, CoreActor?];
  const spaceId = targetId(target);
  const limits = QUOTA_CHECKED_METHODS.has(method) ? await resolveLimits(spaceId) : null;
  const space = await openSpace(spaceId, actor, limits);
  return call(method, args, (name, encoded) => space.invoke(name, encoded));
}

export async function storeUpload(
  target: CoreSpaceTarget,
  originalName: string,
  referenceId: string | null | undefined,
  mimeType: string | null | undefined,
  body: () => Promise<Buffer | null>,
): Promise<string> {
  const spaceId = targetId(target);
  const limits = await resolveLimits(spaceId);
  const space = await openSpace(spaceId, undefined, limits);
  return space.storeUpload(originalName, referenceId, mimeType, body);
}

export type CoreTxInvoke = <M extends CoreMethodName>(
  method: M,
  ...args: Args<M>
) => Promise<CoreResult<M>>;

/** Runs `run` in one transaction; an error it throws rolls back and reaches the caller unchanged. */
export async function coreTx<T>(
  target: CoreSpaceTarget,
  actor: CoreActor | undefined,
  run: (invoke: CoreTxInvoke) => Promise<T>,
): Promise<T> {
  const spaceId = targetId(target);
  const limits = await resolveLimits(spaceId);
  const space = await openSpace(spaceId, actor, limits);
  let result: T | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await space.tx(async (id: number) => {
      try {
        result = await run((method, ...[args]) =>
          call(method, args, (name, encoded) => space.txInvoke(id, name, encoded)),
        );
      } catch (error) {
        failure = { error };
        throw error;
      }
    });
  } catch (error) {
    throw failure ? failure.error : error;
  }
  return result as T;
}
