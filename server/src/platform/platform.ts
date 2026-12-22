import type { Identity } from "@vektorapp/identity";
import type * as Y from "yjs";
import type { ApiRoute } from "#api/server/types.ts";
import type { Database } from "#db/client/connection.ts";
import type { PlatformState } from "#db/client/db.ts";
import type { SpaceIndexRecord } from "#db/spaceIndex.ts";
import type { CollaborationContentFormat } from "#documents/serialization.ts";
import type { PdfReader } from "#files/pdf.ts";
import type { BlobStore } from "#files/storage.ts";
import type { EmailMessage } from "#notifications/email.ts";
import type { Transcriber } from "#transcribe/types.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

interface GlobalDatabase {
  open(): Database;
}

export interface SpaceDatabase {
  reconcile(): Promise<void>;
  /** Where the space's database is, as core's location JSON; null when it has none. */
  locate(spaceId: string): Promise<string | null>;
  allocate(spaceId: string): Promise<SpaceIndexRecord>;
  archive(spaceId: string): Promise<boolean>;
  purge(spaceId: string): Promise<void>;
}

export interface JobCacheStore {
  read(scope: string, key: string): Promise<Buffer | null>;
  write(scope: string, key: string, entry: Buffer): Promise<void>;
  delete(scope: string, key: string): Promise<void>;
}

interface ImageTransformOptions {
  w: number;
  h: number;
  format: string;
  quality: number;
}

interface ImageMetadata {
  width: number;
  height: number;
  format: string;
}

interface ImageTransformer {
  transform(input: Buffer, options: ImageTransformOptions): Promise<Buffer | null>;
  metadata(input: Buffer): Promise<ImageMetadata>;
}

/** What a run may ask of the server while it goes. */
export interface JobHost {
  /** Answers a function the engine does not provide itself. */
  call(name: string, args: unknown[]): unknown;
  log(line: string): void;
  /** Sees the outputs before they are handed on. */
  publish(outputs: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** The way to a machine that runs the script instead of this one. */
export interface RunnerLink {
  callbackUrl: string;
  /** The signal fires when the run ends before the runner reported its result. */
  send(request: Record<string, unknown>, signal: AbortSignal): Promise<void>;
  released(): void;
}

export interface EngineJob {
  script: string;
  inputs: Record<string, unknown>;
  /** How long the run may stay silent. */
  timeoutMs?: number;
  host: JobHost;
  runner?: RunnerLink;
}

interface WorkflowOutcome {
  output?: Record<string, unknown>;
  error?: string;
  steps: Record<string, Record<string, unknown>>;
  droppedSteps: number;
}

export interface JobEngine {
  run(job: EngineJob, signal?: AbortSignal): Promise<Record<string, unknown>>;
  runWorkflow(
    job: EngineJob,
    options: {
      resume: Record<string, Record<string, unknown>>;
      resolve(
        extensionId: string,
        jobId: string,
        inputs: Record<string, unknown>,
      ): Promise<EngineJob>;
      signal: AbortSignal;
    },
  ): { outcome: Promise<WorkflowOutcome>; touch(): void };
  /** Has a runner do something other than a job, and returns the result it reports. */
  runRemote(
    task: {
      request: Record<string, unknown>;
      timeoutMs: number;
      host: JobHost;
      runner: RunnerLink;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  /** Answers a runner's call; null when the run is over or the token is not its own. */
  answer(
    runId: string,
    token: string,
    name: string,
    args: unknown[],
  ): Promise<{ value: unknown } | { error: string } | null>;
  stats(): Promise<{
    active: number;
    waiting: number;
    queuedTotal: number;
    succeededTotal: number;
    failedTotal: number;
  }>;
}

export interface DocSerializer {
  serialize(
    format: CollaborationContentFormat,
    doc: Y.Doc,
    options?: { sanitize?: boolean },
  ): Promise<string>;
  deserialize(format: CollaborationContentFormat, content: string): Promise<Y.Doc>;
}

interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

export interface Mailer {
  available(): boolean;
  send(message: EmailMessage): Promise<void>;
}

export interface SpaceHost {
  at(spaceId: string, time: Date): void;
}

interface GitHost {
  routes: ApiRoute[];
}

export interface LocalJobFile {
  name: string;
  data: Buffer;
}

export interface Platform {
  globalDatabase: GlobalDatabase;
  spaceDatabase: SpaceDatabase;
  identity: Identity;
  blobStore: BlobStore;
  transformCache: BlobStore;
  jobCache: JobCacheStore;
  imageTransformer: ImageTransformer;
  pdf: PdfReader;
  transcriber: Transcriber;
  jobs: JobEngine;
  docSerializer: DocSerializer;
  passwordHasher: PasswordHasher;
  mailer: Mailer;
  spaceHost: SpaceHost;
  fetch: SafeFetch;
  git: GitHost | null;
  localJobFiles(): LocalJobFile[];
  state: PlatformState;
}
