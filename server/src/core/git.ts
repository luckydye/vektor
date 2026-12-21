import { corePlatform } from "#core/client.ts";
import { getDocumentBySlug } from "#core/documents.ts";
import type { CoreBody } from "#core/native/index.d.ts";
import { bodySource, bodyToStream, withBodySource } from "#core/streams.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { repositoryDocumentType } from "#documents/types.ts";

export interface RepositoryDocument {
  id: string;
  writable: boolean;
}

export type CommitFile = { path: string; content?: Buffer };

interface CommitRequest {
  branch: string;
  parent?: string;
  message: string;
  author: { name: string; email: string };
  replace?: boolean;
}

interface CommitResult {
  commit: string;
  branch: string;
  parent: string | null;
}

interface TreeEntry {
  name: string;
  path: string;
  type: "blob" | "tree";
  size: number | null;
}

interface Commit {
  oid: string;
  shortOid: string;
  subject: string;
  author: string;
  authoredAt: string;
  parents: string[];
}

interface RepositoryOverview {
  empty: boolean;
  branch: string;
  branches: string[];
  head: Commit | null;
}

interface RepositoryBlob {
  text: string | null;
  size: number;
  lfs?: { oid: string; available: boolean };
}

interface SizedStream {
  body: ReadableStream<Uint8Array>;
  size: number;
}

export async function resolveRepository(
  store: SpaceStore,
  slug: string,
): Promise<RepositoryDocument | null> {
  const doc = await getDocumentBySlug(store, slug);
  if (!doc || doc.type !== repositoryDocumentType) return null;
  return { id: doc.id, writable: !doc.archived && !doc.readonly };
}

function bodyMeta<T>(body: CoreBody): T {
  if (body.meta === null) throw new Error("The core returned a body without its metadata");
  return JSON.parse(body.meta) as T;
}

function sizedStream(body: CoreBody | null): SizedStream | null {
  if (!body) return null;
  return { body: bodyToStream(body), size: bodyMeta<{ size: number }>(body).size };
}

export async function repositoryOverview(
  spaceId: string,
  documentId: string,
): Promise<RepositoryOverview> {
  const platform = await corePlatform();
  return JSON.parse(await platform.gitOverview(spaceId, documentId)) as RepositoryOverview;
}

export async function repositoryLog(
  spaceId: string,
  documentId: string,
  rev: string,
  limit: number,
): Promise<Commit[]> {
  const platform = await corePlatform();
  return JSON.parse(await platform.gitLog(spaceId, documentId, rev, limit)) as Commit[];
}

export async function repositoryTree(
  spaceId: string,
  documentId: string,
  rev: string,
  path: string,
): Promise<TreeEntry[] | null> {
  const platform = await corePlatform();
  const tree = await platform.gitTree(spaceId, documentId, rev, path);
  return tree === null ? null : (JSON.parse(tree) as TreeEntry[]);
}

export async function repositoryBlob(
  spaceId: string,
  documentId: string,
  rev: string,
  path: string,
): Promise<RepositoryBlob | null> {
  const platform = await corePlatform();
  const blob = await platform.gitBlob(spaceId, documentId, rev, path);
  return blob === null ? null : (JSON.parse(blob) as RepositoryBlob);
}

export async function repositoryFile(
  spaceId: string,
  documentId: string,
  rev: string,
  path: string,
): Promise<SizedStream | null> {
  const platform = await corePlatform();
  return sizedStream(await platform.gitRaw(spaceId, documentId, rev, path));
}

export async function resolveCommit(
  spaceId: string,
  documentId: string,
  rev: string,
): Promise<string | null> {
  const platform = await corePlatform();
  return platform.gitResolveCommit(spaceId, documentId, rev);
}

export async function commitFiles(
  spaceId: string,
  documentId: string,
  request: CommitRequest,
  files: CommitFile[],
): Promise<CommitResult> {
  const platform = await corePlatform();
  const result = await platform.gitCommit(
    spaceId,
    documentId,
    JSON.stringify(request),
    files,
  );
  return JSON.parse(result) as CommitResult;
}

function serviceRequest(
  request: Request,
  path: string,
  query: string,
  remoteUser: string,
): string {
  const header = (name: string) => request.headers.get(name) ?? undefined;
  return JSON.stringify({
    path,
    method: request.method,
    query,
    remoteUser,
    contentType: header("content-type"),
    contentLength: header("content-length"),
    contentEncoding: header("content-encoding"),
    protocol: header("git-protocol"),
  });
}

/** Answers a clone, a fetch or a ref advertisement. */
export async function serveGit(
  spaceId: string,
  documentId: string,
  request: Request,
  path: string,
  query: string,
  remoteUser: string,
): Promise<Response> {
  const platform = await corePlatform();
  // The response may start before git has read the whole request, so the reader outlives this call.
  const body = await platform.gitServe(
    spaceId,
    documentId,
    serviceRequest(request, path, query, remoteUser),
    request.body ? bodySource(request.body.getReader()) : undefined,
  );
  const { status, headers } = bodyMeta<{ status: number; headers: [string, string][] }>(
    body,
  );
  return new Response(bodyToStream(body), { status, headers });
}

/** Runs a push; null when another push moved the same refs first. */
export async function receiveGit(
  spaceId: string,
  documentId: string,
  request: Request,
  path: string,
  query: string,
  remoteUser: string,
): Promise<Response | null> {
  if (!request.body) throw new Error("A push needs a body");
  const platform = await corePlatform();
  const received = await withBodySource(request.body, (source) =>
    platform.gitReceive(
      spaceId,
      documentId,
      serviceRequest(request, path, query, remoteUser),
      source,
    ),
  );
  if (!received.published) return null;
  return new Response(new Uint8Array(received.body), {
    status: received.status,
    headers: received.headers as [string, string][],
  });
}

export async function lfsObjectSize(
  spaceId: string,
  documentId: string,
  oid: string,
): Promise<number | null> {
  const platform = await corePlatform();
  return platform.gitLfsSize(spaceId, documentId, oid);
}

export async function readLfsObject(
  spaceId: string,
  documentId: string,
  oid: string,
): Promise<SizedStream | null> {
  const platform = await corePlatform();
  return sizedStream(await platform.gitLfsGet(spaceId, documentId, oid));
}

export async function storeLfsObject(
  spaceId: string,
  documentId: string,
  oid: string,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  const platform = await corePlatform();
  await withBodySource(body, (source) =>
    platform.gitLfsPut(spaceId, documentId, oid, source),
  );
}
