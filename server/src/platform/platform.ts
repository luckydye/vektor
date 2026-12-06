/**
 * Everything that differs between deployment targets, behind one interface per
 * concern. Each entry point creates one and passes it down; nothing reads it from module scope.
 */

import type * as Y from "yjs";
import type { ApiRoute } from "#api/routes.ts";
import type { SpaceIndexRecord } from "#db/auth/spaceIndex.ts";
import type { Database } from "#db/client/connection.ts";
import type { PlatformState } from "#db/client/db.ts";
import type { CollaborationContentFormat } from "#documents/serialization.ts";
import type { BlobStore } from "#files/storage.ts";
import type { Capabilities } from "#jobs/runtime/capabilities.ts";
import type { CapabilityTable } from "#jobs/runtime/types.ts";
import type { EmailMessage } from "#notifications/email.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

/** The database holding users, sessions and the space index. */
export interface GlobalDatabase {
  open(): Database;
}

/** A space's database as just opened, with what the cache needs to know about it. */
export interface OpenedSpaceDatabase {
  database: Database;
  /** What keeping it open costs: a file descriptor, a network client, or the data itself. */
  kind: "file" | "remote" | "memory";
  /** Where the data lives; a database migrated at one location needs no check there again. */
  location: string;
}

/** Each space's own database, addressed by space ID; where it is stored is the platform's business. */
export interface SpaceDatabase {
  /** Bring the space index in line with what storage holds, once before any space opens. */
  reconcile(): Promise<void>;
  /**
   * The core's `spaceAt` location for this space, or null when the host has no
   * direct database location (for example a Durable Object bound to one space).
   */
  coreLocation?(spaceId: string): Promise<string | null>;
  /** Claim storage for a new space and record the claim in the index. */
  allocate(spaceId: string): Promise<SpaceIndexRecord>;
  /** `create` admits a space whose storage does not exist yet. */
  open(spaceId: string, options: { create: boolean }): Promise<OpenedSpaceDatabase>;
  close(database: Database): void;
  /** Run `fn` as one transaction, as atomic as this storage allows. */
  transaction<T>(database: Database, fn: (tx: Database) => Promise<T>): Promise<T>;
  /** Whether nothing is in flight on the connection, so closing it now cannot cut off a query. */
  idle(database: Database): boolean;
  /** Take a deleted space's data out of reach until it is purged; false when there was none. */
  archive(spaceId: string): Promise<boolean>;
  /** Reclaim whatever a deleted space's database still occupies, index record included. */
  purge(spaceId: string): Promise<void>;
}

/** Storage for job cache entries, held under a budget by evicting the least recently read. */
export interface JobCacheStore {
  /** The entry, or null when missing. Reading is what marks it recently used. */
  read(scope: string, key: string): Promise<Buffer | null>;
  write(scope: string, key: string, entry: Buffer): Promise<void>;
  delete(scope: string, key: string): Promise<void>;
}

export interface ImageTransformOptions {
  /** Target box in px, 0 for unconstrained; never enlarges. */
  w: number;
  h: number;
  /** "webp" | "jpeg" | "png", or "" to keep the input format. */
  format: string;
  quality: number;
}

export interface ImageMetadata {
  width: number;
  height: number;
  format: string;
}

/** Throws when an image cannot be decoded, and inside a transaction (`assertOutsideTransaction`). */
export interface ImageTransformer {
  /** Null when this host has no image support, so the original is served as is. */
  transform(input: Buffer, options: ImageTransformOptions): Promise<Buffer | null>;
  /** Throws when this host has no image support. */
  metadata(input: Buffer): Promise<ImageMetadata>;
}

export interface Embedder {
  /** Stored beside every vector, so a model change is detected as stale. */
  readonly model: string;
  /** Throws inside a transaction (`assertOutsideTransaction`). */
  embed(texts: string[]): Promise<number[][]>;
}

/** One job for a {@link JobVm} to run. */
export interface JobVmRun {
  /** Guest source: a workflow script body or a bundled ESM job. */
  script: string;
  /** Becomes the guest's `input` global. */
  inputs: Record<string, unknown>;
  /** Host calls the guest may make; a name missing here rejects in the guest. */
  capabilities: CapabilityTable;
  /** Each guest log line, which also renews the inactivity deadline. */
  onLog(message: string): void;
  /** How long the job may go without logging or being touched before it fails. */
  timeoutMs?: number;
  /** Aborting stops the job; in-flight host calls reject so it can unwind. */
  signal?: AbortSignal;
}

/** A job underway. */
export interface JobVmRunning {
  /** What the guest returned; rejects when it throws, times out or is aborted. */
  result: Promise<unknown>;
  /** Renew the inactivity deadline for progress the host sees and the guest does not log. */
  touch(): void;
}

/** Runs guest code isolated from the host, which it reaches only through its capabilities. */
export interface JobVm {
  run(job: JobVmRun): JobVmRunning;
  /** Capabilities the host itself backs: the scratch directory and `exec`. */
  hostCapabilities(signal?: AbortSignal): Capabilities;
}

/** Converts collaborative documents to and from their stored content, off the request path where the host can. */
export interface DocSerializer {
  /**
   * `sanitize` runs the stored-HTML allow-list in the worker, so the main thread
   * never parses a large document just to reject markup the tree cannot hold.
   */
  serialize(
    format: CollaborationContentFormat,
    doc: Y.Doc,
    options?: { sanitize?: boolean },
  ): Promise<string>;
  deserialize(format: CollaborationContentFormat, content: string): Promise<Y.Doc>;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

export interface Mailer {
  /** Whether outgoing mail is configured on this host. */
  available(): boolean;
  /** Throws inside a transaction (`assertOutsideTransaction`). */
  send(message: EmailMessage): Promise<void>;
}

/** Where spaces live: one process hosting all of them, or one Durable Object each. */
export interface SpaceHost {
  /**
   * Run the space's background pass (`runSpaceWork`) at `time`, or sooner when
   * an earlier wake is already pending. The pass reports when it is next due.
   */
  at(spaceId: string, time: Date): void;
}

/** Git over HTTP and the repository views, which need a git binary and local disk. */
export interface GitHost {
  routes: ApiRoute[];
  /** Drop whatever local copy of a deleted repository the host keeps. */
  forget(spaceId: string, documentId: string): Promise<void>;
}

export interface LocalJobFile {
  name: string;
  data: Buffer;
}

export interface Platform {
  globalDatabase: GlobalDatabase;
  spaceDatabase: SpaceDatabase;
  /** Uploads and everything else a space stores by key. */
  blobStore: BlobStore;
  /** Transformed image variants, derivable from the uploads and safe to lose. */
  transformCache: BlobStore;
  jobCache: JobCacheStore;
  imageTransformer: ImageTransformer;
  embedder: Embedder;
  jobVm: JobVm;
  docSerializer: DocSerializer;
  passwordHasher: PasswordHasher;
  mailer: Mailer;
  spaceHost: SpaceHost;
  /**
   * `fetch` for caller-influenced URLs, refusing private targets on every redirect
   * hop. Throws inside a transaction (`assertOutsideTransaction`).
   */
  fetch: SafeFetch;
  /** Null where the target cannot run git. */
  git: GitHost | null;
  /** Job bundles an operator dropped next to the server, served as a system extension. */
  localJobFiles(): LocalJobFile[];
  /** Connections and caches shared code keeps for this process, created by `createPlatformState`. */
  state: PlatformState;
}
