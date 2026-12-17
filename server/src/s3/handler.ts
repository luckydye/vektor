import { Permission, ResourceType } from "#acl/permissions.ts";
import { hasPermission } from "#acl/store.ts";
import { checkTokenRateLimit } from "#api/rateLimit.ts";
import type { ApiContext } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { validateAccessTokenById } from "#db/space/accessTokens.ts";
import { getFileIndexEntry, upsertFileIndexEntry } from "#db/space/files.ts";
import { getSpaceBySlug, type Space } from "#db/space/spaces.ts";
import { mimeTypeForExtension } from "#files/fileTypes.ts";
import type { ListOptions, StoredFileInfo } from "#files/storage.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";
import { maxS3ObjectBytes, s3Region, s3SecretAccessKey } from "./credentials.ts";
import { verifyS3Auth } from "./sigv4.ts";
import {
  decodeAwsChunked,
  emptyBodyStream,
  S3RequestError,
  wrapUploadStream,
} from "./streams.ts";
import { escapeXml, newRequestId, s3ErrorResponse, s3XmlResponse } from "./xml.ts";

export type S3RouteKind = "root" | "bucket" | "object";

export interface S3RouteOptions {
  kind: S3RouteKind;
  pattern: string;
}

const S3_PREFIX = "s3/";

const PRESIGN_QUERY_PARAMS = new Set([
  "X-Amz-Algorithm",
  "X-Amz-Credential",
  "X-Amz-Date",
  "X-Amz-Expires",
  "X-Amz-SignedHeaders",
  "X-Amz-Signature",
  "X-Amz-Security-Token",
]);

const BUCKET_LIST_PARAMS = new Set([
  "list-type",
  "prefix",
  "delimiter",
  "max-keys",
  "continuation-token",
  "start-after",
  "encoding-type",
  "fetch-owner",
]);

function requestResource(context: ApiContext): string {
  try {
    return new URL(context.req.raw.url).pathname;
  } catch {
    return context.req.path;
  }
}

function operationQueryKeys(url: URL): string[] {
  return [...url.searchParams.keys()].filter((key) => !PRESIGN_QUERY_PARAMS.has(key));
}

function rejectUnsupportedQuery(
  method: string,
  url: URL,
  allowed: ReadonlySet<string>,
): Response | null {
  for (const key of operationQueryKeys(url)) {
    if (!allowed.has(key)) {
      return s3ErrorResponse(
        method,
        501,
        "NotImplemented",
        `Query parameter '${key}' is not supported by this S3 endpoint.`,
        url.pathname,
      );
    }
  }
  return null;
}

function rejectUnsupportedObjectHeaders(
  method: string,
  headers: Headers,
  resource: string,
): Response | null {
  const unsupported = (message: string) =>
    s3ErrorResponse(method, 501, "NotImplemented", message, resource);

  if (headers.get("x-amz-copy-source")) {
    return unsupported("CopyObject is not supported by this S3 endpoint.");
  }
  if (headers.get("x-amz-acl") || headers.get("x-amz-grant-read")) {
    return unsupported("Object ACLs are not supported by this S3 endpoint.");
  }
  if (headers.get("x-amz-tagging")) {
    return unsupported("Object tagging is not supported by this S3 endpoint.");
  }
  for (const name of headers.keys()) {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("x-amz-server-side-encryption") ||
      lower.startsWith("x-amz-sse-") ||
      lower.startsWith("x-amz-object-lock-") ||
      lower.startsWith("x-amz-grant-") ||
      lower === "x-amz-website-redirect-location"
    ) {
      return unsupported(`Header '${lower}' is not supported by this S3 endpoint.`);
    }
  }
  const storageClass = headers.get("x-amz-storage-class")?.trim();
  if (storageClass && storageClass.toUpperCase() !== "STANDARD") {
    return unsupported("Only the STANDARD storage class is supported.");
  }
  return null;
}

function isValidS3Key(key: string): boolean {
  if (!key || Buffer.byteLength(key, "utf8") > 1024) return false;
  if (key.startsWith("/") || key.endsWith("/") || key.includes("\\")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point of this check
  if (/[\x00-\x1f\x7f]/.test(key)) return false;
  return key
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function validateListPrefix(prefix: string): boolean {
  if (Buffer.byteLength(prefix, "utf8") > 1024) return false;
  if (prefix.includes("\\")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point of this check
  if (/[\x00-\x1f\x7f]/.test(prefix)) return false;
  return !prefix.split("/").some((segment) => segment === "." || segment === "..");
}

interface ContinuationToken {
  startAfter: string;
  skipPrefix?: string;
}

function decodeContinuationToken(raw: string): ContinuationToken | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      k?: unknown;
      s?: unknown;
    };
    if (typeof parsed.k !== "string") return null;
    if (parsed.s !== undefined && typeof parsed.s !== "string") return null;
    return {
      startAfter: parsed.k,
      ...(typeof parsed.s === "string" ? { skipPrefix: parsed.s } : {}),
    };
  } catch {
    return null;
  }
}

function encodeContinuationToken(token: ContinuationToken): string {
  const payload = token.skipPrefix
    ? { k: token.startAfter, s: token.skipPrefix }
    : { k: token.startAfter };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

type ListEntry =
  | { kind: "object"; file: StoredFileInfo; key: string }
  | { kind: "prefix"; prefix: string };

async function listS3Entries(
  storage: Platform["blobStore"],
  spaceId: string,
  options: {
    prefix: string;
    delimiter?: string;
    maxKeys: number;
    startAfter?: string;
    skipPrefix?: string;
  },
): Promise<{ entries: ListEntry[]; truncated: boolean; last?: ListEntry }> {
  if (options.maxKeys === 0) {
    return { entries: [], truncated: false };
  }
  const storedPrefix = `${S3_PREFIX}${options.prefix}`;
  const entries: ListEntry[] = [];
  let last: ListEntry | undefined;
  let truncated = false;
  let lastPrefixSeen: string | undefined;
  let underlyingCursor: string | undefined;
  let firstCall = true;

  outer: while (true) {
    const listOptions: ListOptions = { prefix: storedPrefix, limit: 1000 };
    if (firstCall) {
      if (options.startAfter !== undefined) {
        listOptions.startAfter = `${S3_PREFIX}${options.startAfter}`;
      }
    } else if (underlyingCursor !== undefined) {
      listOptions.cursor = underlyingCursor;
    }
    firstCall = false;

    const page = await storage.list(spaceId, listOptions);
    for (const file of page.files) {
      if (!file.key.startsWith(S3_PREFIX)) continue;
      const key = file.key.slice(S3_PREFIX.length);
      if (options.skipPrefix && key.startsWith(options.skipPrefix)) continue;

      if (options.delimiter) {
        const remainder = key.slice(options.prefix.length);
        const index = remainder.indexOf(options.delimiter);
        if (index !== -1) {
          const commonPrefix =
            options.prefix + remainder.slice(0, index + options.delimiter.length);
          if (lastPrefixSeen === commonPrefix) continue;
          lastPrefixSeen = commonPrefix;
          if (entries.length >= options.maxKeys) {
            truncated = true;
            break outer;
          }
          const entry: ListEntry = { kind: "prefix", prefix: commonPrefix };
          entries.push(entry);
          last = entry;
          continue;
        }
      }

      lastPrefixSeen = undefined;
      if (entries.length >= options.maxKeys) {
        truncated = true;
        break outer;
      }
      const entry: ListEntry = { kind: "object", file, key };
      entries.push(entry);
      last = entry;
    }

    if (page.cursor === undefined) break;
    underlyingCursor = page.cursor;
  }

  return { entries, truncated, last };
}

function encodeListValue(value: string, encode: boolean): string {
  if (!encode) return value;
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function listObjectsResponse(
  method: string,
  bucket: string,
  entries: ListEntry[],
  options: {
    prefix: string;
    delimiter?: string;
    maxKeys: number;
    truncated: boolean;
    last?: ListEntry;
    encodingType?: string;
  },
): Response {
  const encode = options.encodingType === "url";
  const encodeValue = (value: string) => encodeListValue(value, encode);
  const keyCount = entries.length;
  const contents = entries
    .filter(
      (entry): entry is Extract<ListEntry, { kind: "object" }> => entry.kind === "object",
    )
    .map(
      (entry) =>
        `<Contents><Key>${escapeXml(encodeValue(entry.key))}</Key>` +
        `<LastModified>${entry.file.updatedAt.toISOString()}</LastModified>` +
        `<Size>${entry.file.size}</Size>` +
        `<StorageClass>STANDARD</StorageClass></Contents>`,
    )
    .join("");
  const commonPrefixes = entries
    .filter(
      (entry): entry is Extract<ListEntry, { kind: "prefix" }> => entry.kind === "prefix",
    )
    .map(
      (entry) =>
        `<CommonPrefixes><Prefix>${escapeXml(encodeValue(entry.prefix))}</Prefix></CommonPrefixes>`,
    )
    .join("");

  const nextToken =
    options.truncated && options.last
      ? options.last.kind === "prefix"
        ? encodeContinuationToken({
            startAfter: options.last.prefix,
            skipPrefix: options.last.prefix,
          })
        : encodeContinuationToken({ startAfter: options.last.key })
      : undefined;

  const body = [
    "<ListBucketResult>",
    `<Name>${escapeXml(bucket)}</Name>`,
    `<Prefix>${escapeXml(encodeValue(options.prefix))}</Prefix>`,
    ...(options.delimiter
      ? [`<Delimiter>${escapeXml(encodeValue(options.delimiter))}</Delimiter>`]
      : []),
    ...(encode ? ["<EncodingType>url</EncodingType>"] : []),
    `<KeyCount>${keyCount}</KeyCount>`,
    `<MaxKeys>${options.maxKeys}</MaxKeys>`,
    `<IsTruncated>${options.truncated}</IsTruncated>`,
    ...(nextToken
      ? [`<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>`]
      : []),
    contents,
    commonPrefixes,
    "</ListBucketResult>",
  ].join("");

  return s3XmlResponse(
    body,
    200,
    { "x-amz-bucket-region": s3Region() },
    {
      head: method === "HEAD",
    },
  );
}

function parseMaxKeys(url: URL): number | Response {
  const raw = url.searchParams.get("max-keys");
  if (raw === null) return 1000;
  if (!/^\d+$/.test(raw)) {
    return s3ErrorResponse(
      "GET",
      400,
      "InvalidArgument",
      "max-keys must be an integer.",
      url.pathname,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 1000) {
    return s3ErrorResponse(
      "GET",
      400,
      "InvalidArgument",
      "max-keys must be between 0 and 1000.",
      url.pathname,
    );
  }
  return value;
}

function contentTypeFor(
  key: string,
  indexed?: { mimeType: string | null } | null,
): string {
  if (indexed?.mimeType) return indexed.mimeType;
  const extension = key.split(".").pop()?.toLowerCase();
  return mimeTypeForExtension(extension);
}

function objectHeaders(
  info: { etag: string; updatedAt: Date; size: number },
  contentType: string,
  key: string,
): Headers {
  const extension = key.split(".").pop()?.toLowerCase();
  const security = servedFileSecurityHeaders(extension, key.split("/").pop());
  delete security["Access-Control-Allow-Origin"];
  return new Headers({
    "Content-Type": contentType,
    "Content-Length": String(info.size),
    "Last-Modified": info.updatedAt.toUTCString(),
    ETag: info.etag,
    "Accept-Ranges": "bytes",
    "x-amz-request-id": newRequestId(),
    ...security,
  });
}

interface ByteRangeResult {
  start: number;
  end: number;
}

function parseRange(header: string, size: number): ByteRangeResult | null {
  if (header.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    if (size === 0) return null;
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start)) return null;
  const end = endRaw ? Math.min(Number(endRaw), size - 1) : size - 1;
  if (!Number.isSafeInteger(end) || start >= size || start > end) return null;
  return { start, end };
}

async function handlePutObject(
  context: ApiContext,
  space: Space,
  key: string,
  payloadHash: string,
  resource: string,
): Promise<Response> {
  const method = "PUT";
  const headers = context.req.raw.headers;
  const queryRejection = rejectUnsupportedQuery(
    method,
    new URL(context.req.raw.url),
    new Set(),
  );
  if (queryRejection) return queryRejection;
  const headerRejection = rejectUnsupportedObjectHeaders(method, headers, resource);
  if (headerRejection) return headerRejection;

  const platform = context.var.platform;
  const storage = platform.blobStore;
  const storedKey = `${S3_PREFIX}${key}`;
  const maxBytes = maxS3ObjectBytes();
  const normalizedHash = payloadHash.toLowerCase();

  let source = context.req.raw.body ?? emptyBodyStream();
  if (normalizedHash === "streaming-unsigned-payload-trailer") {
    source = decodeAwsChunked(source);
  }

  const contentLength = headers.get("content-length");
  if (
    normalizedHash !== "streaming-unsigned-payload-trailer" &&
    contentLength &&
    /^\d+$/.test(contentLength) &&
    Number(contentLength) > maxBytes
  ) {
    return s3ErrorResponse(
      method,
      400,
      "EntityTooLarge",
      `Your proposed upload exceeds the maximum allowed object size of ${maxBytes} bytes.`,
      resource,
    );
  }

  const expectedSha256 = /^[0-9a-f]{64}$/.test(normalizedHash)
    ? normalizedHash
    : undefined;
  const wrapped = wrapUploadStream(source, { maxBytes, expectedSha256 });
  const contentType =
    headers.get("content-type")?.trim() ||
    mimeTypeForExtension(key.split(".").pop()?.toLowerCase()) ||
    "application/octet-stream";

  await storage.putStream(space.id, storedKey, wrapped.stream, contentType);

  const info = await storage.stat(space.id, storedKey);
  if (!info) {
    return s3ErrorResponse(
      method,
      500,
      "InternalError",
      "The stored object could not be read back.",
      resource,
    );
  }

  await upsertFileIndexEntry(
    { platform, spaceId: space.id },
    {
      path: storedKey,
      documentId: null,
      originalName: key.split("/").pop() || key,
      mimeType: contentType,
      size: info.size,
      width: null,
      height: null,
      url: storage.url(space.id, storedKey),
      extractedText: null,
    },
  );

  return new Response(null, {
    status: 200,
    headers: {
      ETag: info.etag,
      "x-amz-request-id": newRequestId(),
    },
  });
}

async function handleGetObject(
  context: ApiContext,
  space: Space,
  key: string,
  resource: string,
  head: boolean,
): Promise<Response> {
  const method = head ? "HEAD" : "GET";
  const url = new URL(context.req.raw.url);
  const queryRejection = rejectUnsupportedQuery(method, url, new Set());
  if (queryRejection) return queryRejection;
  const headerRejection = rejectUnsupportedObjectHeaders(
    method,
    context.req.raw.headers,
    resource,
  );
  if (headerRejection) return headerRejection;

  const platform = context.var.platform;
  const storage = platform.blobStore;
  const storedKey = `${S3_PREFIX}${key}`;
  const info = await storage.stat(space.id, storedKey);
  if (!info) {
    return s3ErrorResponse(
      method,
      404,
      "NoSuchKey",
      "The specified key does not exist.",
      resource,
    );
  }
  const indexed = await getFileIndexEntry(platform, space.id, storedKey);
  const headers = objectHeaders(info, contentTypeFor(key, indexed), key);

  if (head) {
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = context.req.raw.headers.get("range");
  if (rangeHeader) {
    const range = parseRange(rangeHeader, info.size);
    if (!range) {
      return s3ErrorResponse(
        method,
        416,
        "InvalidRange",
        "The requested range is not satisfiable.",
        resource,
        { "Content-Range": `bytes */${info.size}` },
      );
    }
    const stream = await storage.readStream(space.id, storedKey, range);
    if (!stream) {
      return s3ErrorResponse(
        method,
        404,
        "NoSuchKey",
        "The specified key does not exist.",
        resource,
      );
    }
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${info.size}`);
    headers.set("Content-Length", String(range.end - range.start + 1));
    return new Response(stream, { status: 206, headers });
  }

  const stream = await storage.readStream(space.id, storedKey);
  if (!stream) {
    return s3ErrorResponse(
      method,
      404,
      "NoSuchKey",
      "The specified key does not exist.",
      resource,
    );
  }
  return new Response(stream, { status: 200, headers });
}

async function handleDeleteObject(
  context: ApiContext,
  space: Space,
  key: string,
  resource: string,
): Promise<Response> {
  const method = "DELETE";
  const queryRejection = rejectUnsupportedQuery(
    method,
    new URL(context.req.raw.url),
    new Set(),
  );
  if (queryRejection) return queryRejection;
  const headerRejection = rejectUnsupportedObjectHeaders(
    method,
    context.req.raw.headers,
    resource,
  );
  if (headerRejection) return headerRejection;

  const platform = context.var.platform;
  const storedKey = `${S3_PREFIX}${key}`;
  await platform.blobStore.delete(space.id, storedKey);
  await invoke({ platform, spaceId: space.id }, "files.delete", { path: storedKey });
  return new Response(null, {
    status: 204,
    headers: { "x-amz-request-id": newRequestId() },
  });
}

async function handleObject(
  context: ApiContext,
  space: Space,
  method: string,
  key: string,
  payloadHash: string,
  resource: string,
): Promise<Response> {
  if (!isValidS3Key(key)) {
    return s3ErrorResponse(
      method,
      400,
      "InvalidArgument",
      "The object key is not supported by this S3 endpoint.",
      resource,
    );
  }
  if (method === "PUT") {
    return handlePutObject(context, space, key, payloadHash, resource);
  }
  if (method === "GET" || method === "HEAD") {
    return handleGetObject(context, space, key, resource, method === "HEAD");
  }
  if (method === "DELETE") {
    return handleDeleteObject(context, space, key, resource);
  }
  return s3ErrorResponse(
    method,
    501,
    "NotImplemented",
    "This object operation is not supported by this S3 endpoint.",
    resource,
  );
}

async function handleBucket(
  context: ApiContext,
  space: Space,
  bucket: string,
  method: string,
  resource: string,
): Promise<Response> {
  const url = new URL(context.req.raw.url);
  const queryRejection = rejectUnsupportedQuery(
    method,
    url,
    method === "GET" ? BUCKET_LIST_PARAMS : new Set(),
  );
  if (queryRejection) return queryRejection;

  if (method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Length": "0",
        "x-amz-bucket-region": s3Region(),
        "x-amz-request-id": newRequestId(),
      },
    });
  }

  if (method !== "GET") {
    return s3ErrorResponse(
      method,
      501,
      "NotImplemented",
      "Bucket management is not supported by this S3 endpoint.",
      resource,
    );
  }

  if (url.searchParams.get("list-type") !== "2") {
    return s3ErrorResponse(
      method,
      501,
      "NotImplemented",
      "ListObjects v1 is not supported; use ListObjectsV2 (list-type=2).",
      resource,
    );
  }

  const prefix = url.searchParams.get("prefix") ?? "";
  if (!validateListPrefix(prefix)) {
    return s3ErrorResponse(
      method,
      400,
      "InvalidArgument",
      "The prefix is not supported by this S3 endpoint.",
      resource,
    );
  }
  const delimiterRaw = url.searchParams.get("delimiter");
  const delimiter =
    delimiterRaw === null || delimiterRaw === "" ? undefined : delimiterRaw;
  if (
    delimiter &&
    (delimiter.length > 1024 ||
      delimiter.includes("\\") ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point of this check
      /[\x00-\x1f\x7f]/.test(delimiter))
  ) {
    return s3ErrorResponse(
      method,
      400,
      "InvalidArgument",
      "The delimiter is not supported by this S3 endpoint.",
      resource,
    );
  }
  const maxKeys = parseMaxKeys(url);
  if (maxKeys instanceof Response) return maxKeys;

  const encodingType = url.searchParams.get("encoding-type") ?? undefined;
  if (encodingType !== undefined && encodingType !== "url") {
    return s3ErrorResponse(
      method,
      400,
      "InvalidArgument",
      "encoding-type must be 'url'.",
      resource,
    );
  }

  let startAfter: string | undefined;
  let skipPrefix: string | undefined;
  const continuationRaw = url.searchParams.get("continuation-token");
  if (continuationRaw !== null) {
    const token = decodeContinuationToken(continuationRaw);
    if (!token) {
      return s3ErrorResponse(
        method,
        400,
        "InvalidArgument",
        "The continuation token provided is incorrect.",
        resource,
      );
    }
    startAfter = token.startAfter;
    skipPrefix = token.skipPrefix;
  } else {
    startAfter = url.searchParams.get("start-after") ?? undefined;
  }

  const listed = await listS3Entries(context.var.platform.blobStore, space.id, {
    prefix,
    delimiter,
    maxKeys,
    startAfter,
    skipPrefix,
  });

  return listObjectsResponse(method, bucket, listed.entries, {
    prefix,
    delimiter,
    maxKeys,
    truncated: listed.truncated,
    last: listed.last,
    encodingType,
  });
}

async function authorizeBucketAccess(
  platform: Platform,
  space: Space,
  tokenId: string,
  method: string,
): Promise<boolean> {
  const write =
    method === "PUT" || method === "POST" || method === "DELETE" || method === "PATCH";
  const required = write ? Permission.EDITOR : Permission.VIEWER;
  return await hasPermission(
    platform,
    space.id,
    ResourceType.SPACE,
    space.id,
    tokenId,
    required,
  );
}

export async function handleS3Request(
  context: ApiContext,
  options: S3RouteOptions,
): Promise<Response> {
  const method = context.req.method.toUpperCase();
  const url = new URL(context.req.raw.url);
  const resource = requestResource(context);

  try {
    const auth = verifyS3Auth({
      method,
      url: context.req.raw.url,
      headers: context.req.raw.headers,
      region: s3Region(),
      secretForAccessKey: (accessKeyId) =>
        accessKeyId.startsWith("token_") ? s3SecretAccessKey(accessKeyId) : null,
    });
    if (!auth.ok) {
      return s3ErrorResponse(method, auth.status, auth.code, auth.message, resource);
    }

    if (options.kind === "root") {
      return s3ErrorResponse(
        method,
        501,
        "NotImplemented",
        "ListBuckets is not supported; address a space bucket directly.",
        resource,
      );
    }

    const bucket = context.var.params.bucket;
    if (!bucket) {
      return s3ErrorResponse(
        method,
        400,
        "InvalidBucketName",
        "The bucket name is invalid.",
        resource,
      );
    }
    const platform = context.var.platform;
    const space = await getSpaceBySlug(platform, bucket);
    if (!space) {
      return s3ErrorResponse(
        method,
        404,
        "NoSuchBucket",
        "The specified bucket does not exist.",
        resource,
      );
    }

    const token = await validateAccessTokenById(
      { platform, spaceId: space.id },
      auth.accessKeyId,
    );
    if (!token) {
      return s3ErrorResponse(
        method,
        403,
        "InvalidAccessKeyId",
        "The AWS Access Key Id you provided does not exist in our records.",
        resource,
      );
    }

    const limit = checkTokenRateLimit({
      tokenId: token.tokenId,
      pattern: options.pattern,
      method,
    });
    if (limit && !limit.allowed) {
      return s3ErrorResponse(method, 429, "SlowDown", "Too many requests.", resource, {
        "Retry-After": String(limit.retryAfterSeconds),
        "X-Limit-Remaining": "0",
      });
    }

    const allowed = await authorizeBucketAccess(platform, space, token.tokenId, method);
    if (!allowed) {
      return s3ErrorResponse(method, 403, "AccessDenied", "Access Denied", resource);
    }

    const response =
      options.kind === "bucket"
        ? await handleBucket(context, space, bucket, method, resource)
        : await handleObject(
            context,
            space,
            method,
            context.var.params.path ?? "",
            auth.payloadHash,
            resource,
          );
    if (limit) response.headers.set("X-Limit-Remaining", String(limit.remaining));
    return response;
  } catch (error) {
    if (error instanceof S3RequestError) {
      return s3ErrorResponse(method, error.status, error.code, error.message, resource);
    }
    appLogger.error("S3 request error", { error, method, path: url.pathname });
    return s3ErrorResponse(
      method,
      500,
      "InternalError",
      "We encountered an internal error. Please try again.",
      resource,
    );
  }
}
