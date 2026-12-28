import { AclFailure } from "#acl/errors.ts";
import { canAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { type BasicAuthUser, verifyBasicAuthUser } from "#api/basicAuth.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { repositoryDocumentType } from "#documents/types.ts";
import { receiveGit, serveGit } from "#git/http.ts";
import { appLogger } from "#observability/logger.ts";
import type { AccessServices } from "#services/services.ts";
import { getSpaceBySlug } from "#spaces/spaces.ts";
import {
  answerLfsBatch,
  getLfsObject,
  isLfsOid,
  lfsResponse,
  parseLfsBatch,
  putLfsObject,
} from "./lfs.ts";

const GIT_SUFFIX = ".git";

const LFS_PATH = "info/lfs/";

interface RepositoryDocument {
  id: string;
  writable: boolean;
}

async function resolveRepository(
  spaceId: string,
  slug: string,
): Promise<RepositoryDocument | null> {
  const doc = await invoke(spaceId, "documents.getBySlug", { slug });
  if (!doc || doc.type !== repositoryDocumentType) return null;
  return { id: doc.id, writable: !doc.archived && !doc.readonly };
}

function unauthorized(): Response {
  return new Response("Authentication required\n", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Vektor Git"',
      "Content-Type": "text/plain",
    },
  });
}

function notFound(): Response {
  return new Response("Not found\n", {
    status: 404,
    headers: { "Content-Type": "text/plain" },
  });
}

function isAllowedGitPath(path: string): boolean {
  if (
    path === "info/refs" ||
    path === "git-upload-pack" ||
    path === "git-receive-pack" ||
    path === "HEAD"
  ) {
    return true;
  }
  return /^objects\/(?:info\/(?:packs|alternates|http-alternates)|pack\/pack-[0-9a-f]{40,64}\.(?:idx|pack)|[0-9a-f]{2}\/[0-9a-f]{38,62})$/.test(
    path,
  );
}

function isWrite(path: string, url: URL): boolean {
  return (
    path === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack"
  );
}

async function mayReach(
  services: AccessServices,
  caller: BasicAuthUser,
  spaceId: string,
  documentId: string,
  required: Permission,
): Promise<boolean> {
  const target = { type: ResourceType.DOCUMENT, id: documentId };
  if (caller.job) {
    if (!caller.job.userId) return true;
    return canAccess(services, spaceId, target, caller.job.userId, required);
  }
  if (caller.token) {
    if (caller.token.spaceId !== spaceId) return false;
    return canAccess(services, spaceId, target, caller.token.result.tokenId, required);
  }
  return canAccess(services, spaceId, target, caller.id, required);
}

async function authorize(
  services: AccessServices,
  caller: BasicAuthUser,
  spaceId: string,
  repository: RepositoryDocument,
  write: boolean,
): Promise<Response | null> {
  const required = write ? Permission.EDITOR : Permission.VIEWER;
  let allowed = false;
  try {
    allowed = await mayReach(services, caller, spaceId, repository.id, required);
  } catch (error) {
    if (!(error instanceof AclFailure)) throw error;
  }
  if (!allowed) {
    if (!write) return notFound();
    return (await mayReach(services, caller, spaceId, repository.id, Permission.VIEWER))
      ? new Response("Write access required\n", { status: 403 })
      : notFound();
  }

  if (write && !repository.writable) {
    return new Response("Repository is archived or read-only\n", {
      status: 403,
      headers: { "Content-Type": "text/plain" },
    });
  }
  return null;
}

async function handleLfs(
  context: ApiContext,
  caller: BasicAuthUser,
  spaceId: string,
  repository: RepositoryDocument,
  path: string,
): Promise<Response> {
  const method = context.req.method;

  if (path === "objects/batch" && method === "POST") {
    const request = parseLfsBatch(await context.req.raw.json().catch(() => null));
    if (!request) return lfsResponse(422, { message: "Unsupported batch request" });
    const refused = await authorize(
      context.var.services,
      caller,
      spaceId,
      repository,
      request.operation === "upload",
    );
    if (refused) return refused;
    const batchUrl = new URL(context.req.raw.url);
    return answerLfsBatch(
      spaceId,
      repository.id,
      request,
      `${batchUrl.origin}${batchUrl.pathname.slice(0, -"/batch".length)}`,
      context.req.raw.headers.get("Authorization"),
    );
  }

  const oid = path.startsWith("objects/") ? path.slice("objects/".length) : "";
  const body = context.req.raw.body;
  if (isLfsOid(oid) && method === "PUT" && body) {
    const refused = await authorize(
      context.var.services,
      caller,
      spaceId,
      repository,
      true,
    );
    if (refused) return refused;
    return putLfsObject(spaceId, repository.id, oid, body);
  }
  if (isLfsOid(oid) && method === "GET") {
    const refused = await authorize(
      context.var.services,
      caller,
      spaceId,
      repository,
      false,
    );
    if (refused) return refused;
    return getLfsObject(spaceId, repository.id, oid);
  }

  return notFound();
}

/**
 * Git smart HTTP reference discovery.
 *
 * @method GET
 * @tag Git
 * @param spaceSlug Slug of the space the repository belongs to.
 * @param repo Repository document slug.
 * @param gitPath Remaining smart-HTTP path, e.g. `info/refs` or `git-upload-pack`.
 * @note Git smart HTTP for a repository document. This is the clone URL, so it lives outside `/api`.
 */
/**
 * Git smart HTTP upload-pack / receive-pack.
 *
 * @method POST
 * @tag Git
 */
export const ALL: ApiRouteHandler = async (context) => {
  const spaceSlug = context.var.params.spaceSlug;
  const repoParam = context.var.params.repo;
  const path = context.var.params.gitPath;
  if (!spaceSlug || !repoParam || !path) return notFound();

  const slug = repoParam.endsWith(GIT_SUFFIX)
    ? repoParam.slice(0, -GIT_SUFFIX.length)
    : repoParam;

  const space = await getSpaceBySlug(context.var.services, spaceSlug);
  if (!space) return notFound();

  const repository = await resolveRepository(space.id, slug);
  if (!repository) return notFound();

  const caller = await verifyBasicAuthUser(context, space.id);
  if (!caller) return unauthorized();

  if (path.startsWith(LFS_PATH)) {
    return handleLfs(context, caller, space.id, repository, path.slice(LFS_PATH.length));
  }

  if (!isAllowedGitPath(path)) return notFound();

  const requestUrl = new URL(context.req.raw.url);
  const query = requestUrl.search.slice(1);
  const write = isWrite(path, requestUrl);
  const refused = await authorize(
    context.var.services,
    caller,
    space.id,
    repository,
    write,
  );
  if (refused) return refused;

  const request = context.req.raw;
  if (path !== "git-receive-pack") {
    return serveGit(space.id, repository.id, request, path, query, caller.email);
  }

  const received = await receiveGit(
    space.id,
    repository.id,
    request,
    path,
    query,
    caller.email,
  );
  if (received) return received;

  appLogger.warn("Push rejected: refs moved underneath it", {
    spaceId: space.id,
    documentId: repository.id,
  });
  return new Response(
    "Rejected: another push moved these refs first. Fetch, rebase and try again.\n",
    { status: 409, headers: { "Content-Type": "text/plain" } },
  );
};
