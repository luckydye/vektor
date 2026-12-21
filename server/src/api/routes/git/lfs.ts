import { corePlatform } from "#core/client.ts";
import { parseCoreError } from "#core/errors.ts";
import { bodyToStream, withBodySource } from "#core/streams.ts";

const LFS_TYPE = "application/vnd.git-lfs+json";

interface LfsBatchRequest {
  operation: "upload" | "download";
  objects: { oid: string; size: number }[];
}

export function isLfsOid(oid: string): boolean {
  return /^[0-9a-f]{64}$/.test(oid);
}

export function lfsResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": LFS_TYPE },
  });
}

export function parseLfsBatch(body: unknown): LfsBatchRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const { operation, objects, transfers, hash_algo } = body as Record<string, unknown>;
  if (operation !== "upload" && operation !== "download") return null;
  if (!Array.isArray(objects)) return null;
  if (Array.isArray(transfers) && !transfers.includes("basic")) return null;
  if (hash_algo !== undefined && hash_algo !== "sha256") return null;
  const pointers: LfsBatchRequest["objects"] = [];
  for (const object of objects) {
    const { oid, size } = (object ?? {}) as Record<string, unknown>;
    if (typeof oid !== "string" || !isLfsOid(oid)) return null;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
    pointers.push({ oid, size });
  }
  return { operation, objects: pointers };
}

export async function answerLfsBatch(
  spaceId: string,
  documentId: string,
  request: LfsBatchRequest,
  objectsUrl: string,
  authorization: string | null,
): Promise<Response> {
  const header = authorization ? { Authorization: authorization } : undefined;
  const core = await corePlatform();
  const objects = await Promise.all(
    request.objects.map(async ({ oid, size }) => {
      const stored = await core.gitLfsSize(spaceId, documentId, oid);
      const action = { href: `${objectsUrl}/${oid}`, header };
      if (request.operation === "upload") {
        if (stored === size) return { oid, size };
        return { oid, size, actions: { upload: action } };
      }
      if (stored === null) {
        return { oid, size, error: { code: 404, message: "Object not found" } };
      }
      return { oid, size: stored, actions: { download: action } };
    }),
  );
  return lfsResponse(200, { transfer: "basic", objects, hash_algo: "sha256" });
}

export async function putLfsObject(
  spaceId: string,
  documentId: string,
  oid: string,
  body: ReadableStream<Uint8Array>,
): Promise<Response> {
  const core = await corePlatform();
  try {
    await withBodySource(body, (source) =>
      core.gitLfsPut(spaceId, documentId, oid, source),
    );
  } catch (error) {
    const { kind, message } = parseCoreError(error);
    if (kind !== "invalid") throw error;
    return lfsResponse(422, { message });
  }
  return new Response(null, { status: 200 });
}

export async function getLfsObject(
  spaceId: string,
  documentId: string,
  oid: string,
): Promise<Response> {
  const core = await corePlatform();
  const object = await core.gitLfsGet(spaceId, documentId, oid);
  if (!object) return lfsResponse(404, { message: "Object not found" });
  return new Response(bodyToStream(object), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
    },
  });
}
