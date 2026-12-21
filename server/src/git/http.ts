import { corePlatform } from "#core/client.ts";
import { bodySource, bodyToStream, withBodySource } from "#core/streams.ts";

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
  return new Response(bodyToStream(body), body.head);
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
    headers: received.headers,
  });
}
