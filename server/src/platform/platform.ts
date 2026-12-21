import type * as Y from "yjs";
import type { ApiRoute } from "#api/server/types.ts";
import type { SpaceIndexRecord } from "#db/auth/spaceIndex.ts";
import type { Database } from "#db/client/connection.ts";
import type { PlatformState } from "#db/client/db.ts";
import type { CollaborationContentFormat } from "#documents/serialization.ts";
import type { PdfReader } from "#files/pdf.ts";
import type { BlobStore } from "#files/storage.ts";
import type { Capabilities } from "#jobs/runtime/capabilities.ts";
import type { CapabilityTable } from "#jobs/runtime/types.ts";
import type { EmailMessage } from "#notifications/email.ts";
import type { Transcriber } from "#transcribe/types.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

interface GlobalDatabase {
  open(): Database;
}

export interface SpaceDatabase {
  reconcile(): Promise<void>;
  coreLocation?(spaceId: string): Promise<string | null>;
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

interface Embedder {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

export interface JobVmRun {
  script: string;
  inputs: Record<string, unknown>;
  capabilities: CapabilityTable;
  onLog(message: string): void;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface JobVmRunning {
  result: Promise<unknown>;
  touch(): void;
}

export interface JobVm {
  run(job: JobVmRun): JobVmRunning;
  hostCapabilities(signal?: AbortSignal): Capabilities;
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
  forget(spaceId: string, documentId: string): Promise<void>;
}

export interface LocalJobFile {
  name: string;
  data: Buffer;
}

export interface Platform {
  globalDatabase: GlobalDatabase;
  spaceDatabase: SpaceDatabase;
  blobStore: BlobStore;
  transformCache: BlobStore;
  jobCache: JobCacheStore;
  imageTransformer: ImageTransformer;
  pdf: PdfReader;
  embedder: Embedder;
  transcriber: Transcriber;
  jobVm: JobVm;
  docSerializer: DocSerializer;
  passwordHasher: PasswordHasher;
  mailer: Mailer;
  spaceHost: SpaceHost;
  fetch: SafeFetch;
  git: GitHost | null;
  localJobFiles(): LocalJobFile[];
  state: PlatformState;
}
