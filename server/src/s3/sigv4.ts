import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const S3_SIGNING_ALGORITHM = "AWS4-HMAC-SHA256";
export const MAX_PRESIGN_EXPIRY_SECONDS = 7 * 24 * 60 * 60;
export const CLOCK_SKEW_SECONDS = 15 * 60;

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

export interface S3AuthFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export interface S3AuthSuccess {
  ok: true;
  accessKeyId: string;
  presigned: boolean;
  payloadHash: string;
  expiresAt?: number;
}

export type S3AuthResult = S3AuthSuccess | S3AuthFailure;

export interface VerifyS3AuthInput {
  method: string;
  url: string;
  headers: Headers;
  region: string;
  secretForAccessKey: (accessKeyId: string) => string | null;
  nowSeconds?: number;
}

function fail(status: number, code: string, message: string): S3AuthFailure {
  return { ok: false, status, code, message };
}

export function awsUriEncode(value: string, keepSlash = false): string {
  const bytes = Buffer.from(value, "utf8");
  let out = "";
  for (const byte of bytes) {
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d ||
      byte === 0x5f ||
      byte === 0x2e ||
      byte === 0x7e ||
      (keepSlash && byte === 0x2f);
    if (isUnreserved) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function rawPathAndQuery(url: string): { path: string; query: string } {
  const scheme = url.indexOf("://");
  const pathStart = url.indexOf("/", scheme === -1 ? 0 : scheme + 3);
  let rest = pathStart === -1 ? "/" : url.slice(pathStart);
  const hash = rest.indexOf("#");
  if (hash !== -1) rest = rest.slice(0, hash);
  const question = rest.indexOf("?");
  if (question === -1) return { path: rest || "/", query: "" };
  return {
    path: rest.slice(0, question) || "/",
    query: rest.slice(question + 1),
  };
}

function decodeQueryPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function canonicalQueryString(rawQuery: string, omitSignature = false): string {
  if (!rawQuery) return "";
  const pairs: Array<[string, string]> = [];
  for (const part of rawQuery.split("&")) {
    if (!part) continue;
    const equals = part.indexOf("=");
    const rawKey = equals === -1 ? part : part.slice(0, equals);
    const rawValue = equals === -1 ? "" : part.slice(equals + 1);
    const key = decodeQueryPart(rawKey);
    if (omitSignature && key === "X-Amz-Signature") continue;
    pairs.push([awsUriEncode(key), awsUriEncode(decodeQueryPart(rawValue))]);
  }
  pairs.sort(([ak, av], [bk, bv]) =>
    ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1,
  );
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function canonicalHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function s3SigningKey(
  secretAccessKey: string,
  date: string,
  region: string,
): Buffer {
  const dateKey = hmacSha256(`AWS4${secretAccessKey}`, date);
  const regionKey = hmacSha256(dateKey, region);
  const serviceKey = hmacSha256(regionKey, "s3");
  return hmacSha256(serviceKey, "aws4_request");
}

export function s3Signature(input: {
  secretAccessKey: string;
  method: string;
  canonicalUri: string;
  canonicalQuery: string;
  canonicalHeaders: string;
  signedHeaders: string;
  payloadHash: string;
  amzDate: string;
  date: string;
  region: string;
}): string {
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.canonicalUri,
    input.canonicalQuery,
    input.canonicalHeaders,
    input.signedHeaders,
    input.payloadHash,
  ].join("\n");
  const scope = `${input.date}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    S3_SIGNING_ALGORITHM,
    input.amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  return createHmac(
    "sha256",
    s3SigningKey(input.secretAccessKey, input.date, input.region),
  )
    .update(stringToSign, "utf8")
    .digest("hex");
}

interface CredentialParts {
  accessKeyId: string;
  date: string;
  region: string;
}

function parseCredential(value: string): CredentialParts | null {
  const parts = value.split("/");
  if (parts.length !== 5) return null;
  const [accessKeyId, date, region, service, terminator] = parts;
  if (!accessKeyId || !/^\d{8}$/.test(date) || !region) return null;
  if (service !== "s3" || terminator !== "aws4_request") return null;
  return { accessKeyId, date, region };
}

function parseAmzDate(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(ms)) return null;
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return Math.floor(ms / 1000);
}

interface ParsedAuthHeader {
  accessKeyId: string;
  date: string;
  region: string;
  signedHeaders: string;
  signature: string;
  amzDate: string;
}

function parseAuthorizationHeader(header: string): ParsedAuthHeader | S3AuthFailure {
  if (!header.startsWith(`${S3_SIGNING_ALGORITHM} `)) {
    return fail(403, "AccessDenied", "Unsupported authorization mechanism.");
  }
  const match =
    /^AWS4-HMAC-SHA256\s+Credential=([^,\s]+)\s*,\s*SignedHeaders=([^,\s]+)\s*,\s*Signature=([^,\s]+)\s*$/.exec(
      header,
    );
  if (!match) {
    return fail(
      400,
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed.",
    );
  }
  const credential = parseCredential(match[1]);
  if (!credential) {
    return fail(
      400,
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed.",
    );
  }
  return {
    ...credential,
    signedHeaders: match[2],
    signature: match[3],
    amzDate: "",
  };
}

interface ParsedPresigned {
  accessKeyId: string;
  date: string;
  region: string;
  signedHeaders: string;
  signature: string;
  amzDate: string;
  expires: number;
}

function parsePresigned(query: URLSearchParams): ParsedPresigned | S3AuthFailure {
  const algorithm = query.get("X-Amz-Algorithm");
  const credentialRaw = query.get("X-Amz-Credential");
  const amzDate = query.get("X-Amz-Date");
  const expiresRaw = query.get("X-Amz-Expires");
  const signedHeaders = query.get("X-Amz-SignedHeaders");
  const signature = query.get("X-Amz-Signature");

  if (algorithm !== S3_SIGNING_ALGORITHM) {
    return fail(
      400,
      "AuthorizationQueryParametersError",
      "X-Amz-Algorithm must be AWS4-HMAC-SHA256.",
    );
  }
  if (!credentialRaw || !amzDate || !expiresRaw || !signedHeaders || !signature) {
    return fail(
      400,
      "AuthorizationQueryParametersError",
      "The authorization query parameters are incomplete.",
    );
  }
  if (!/^\d+$/.test(expiresRaw)) {
    return fail(
      400,
      "AuthorizationQueryParametersError",
      "X-Amz-Expires must be an integer number of seconds.",
    );
  }
  const expires = Number(expiresRaw);
  if (!Number.isSafeInteger(expires) || expires <= 0) {
    return fail(
      400,
      "AuthorizationQueryParametersError",
      "X-Amz-Expires must be a positive number of seconds.",
    );
  }
  if (expires > MAX_PRESIGN_EXPIRY_SECONDS) {
    return fail(
      400,
      "AuthorizationQueryParametersError",
      `X-Amz-Expires must be at most ${MAX_PRESIGN_EXPIRY_SECONDS} seconds.`,
    );
  }
  const credential = parseCredential(credentialRaw);
  if (!credential) {
    return fail(
      400,
      "AuthorizationQueryParametersError",
      "X-Amz-Credential is malformed.",
    );
  }
  return {
    ...credential,
    signedHeaders,
    signature,
    amzDate,
    expires,
  };
}

function timingSafeHexEqual(expected: string, given: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(given)) return false;
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(given.toLowerCase(), "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyS3Auth(input: VerifyS3AuthInput): S3AuthResult {
  const method = input.method.toUpperCase();
  const headers = input.headers;
  const parsedUrl = new URL(input.url);
  const { path: rawPath, query: rawQuery } = rawPathAndQuery(input.url);
  const searchParams = parsedUrl.searchParams;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  const sessionToken =
    headers.get("x-amz-security-token")?.trim() ||
    searchParams.get("X-Amz-Security-Token")?.trim();
  if (sessionToken) {
    return fail(
      501,
      "NotImplemented",
      "Session tokens are not supported by this S3 endpoint.",
    );
  }

  const authorization = headers.get("authorization")?.trim();
  const hasPresignedParams =
    searchParams.has("X-Amz-Algorithm") ||
    searchParams.has("X-Amz-Credential") ||
    searchParams.has("X-Amz-Signature");
  if (authorization && hasPresignedParams) {
    return fail(
      400,
      "InvalidRequest",
      "A request cannot carry both an Authorization header and presigned query parameters.",
    );
  }
  if (!authorization && !hasPresignedParams) {
    return fail(403, "AccessDenied", "Anonymous access is not allowed.");
  }

  let presigned = false;
  let accessKeyId: string;
  let date: string;
  let region: string;
  let signedHeadersRaw: string;
  let signature: string;
  let amzDate: string;
  let expires: number | undefined;

  presigned = !authorization;
  if (presigned) {
    const parsed = parsePresigned(searchParams);
    if ("ok" in parsed) return parsed;
    const auth = parsed as ParsedPresigned;
    accessKeyId = auth.accessKeyId;
    date = auth.date;
    region = auth.region;
    signedHeadersRaw = auth.signedHeaders;
    signature = auth.signature;
    amzDate = auth.amzDate;
    expires = auth.expires;
  } else {
    const parsed = parseAuthorizationHeader(authorization as string);
    if ("ok" in parsed) return parsed;
    const auth = parsed as ParsedAuthHeader;
    accessKeyId = auth.accessKeyId;
    date = auth.date;
    region = auth.region;
    signedHeadersRaw = auth.signedHeaders;
    signature = auth.signature;
    const headerDate = headers.get("x-amz-date")?.trim();
    if (!headerDate) {
      return fail(400, "AuthorizationHeaderMalformed", "x-amz-date header is required.");
    }
    amzDate = headerDate;
  }

  if (region !== input.region) {
    return fail(
      400,
      "AuthorizationHeaderMalformed",
      `The authorization credential region '${region}' does not match '${input.region}'.`,
    );
  }
  if (amzDate.slice(0, 8) !== date) {
    return fail(
      400,
      "AuthorizationHeaderMalformed",
      "The authorization credential date does not match x-amz-date.",
    );
  }
  const timestamp = parseAmzDate(amzDate);
  if (timestamp === null) {
    return fail(
      400,
      "AuthorizationHeaderMalformed",
      "The x-amz-date value is malformed.",
    );
  }

  if (presigned) {
    const expiry = expires ?? 0;
    if (nowSeconds > timestamp + expiry) {
      return fail(403, "AccessDenied", "Request has expired.");
    }
  }
  if (timestamp - nowSeconds > CLOCK_SKEW_SECONDS) {
    return fail(
      403,
      "RequestTimeTooSkewed",
      "The difference between the request time and the current time is too large.",
    );
  }
  if (!presigned && nowSeconds - timestamp > CLOCK_SKEW_SECONDS) {
    return fail(
      403,
      "RequestTimeTooSkewed",
      "The difference between the request time and the current time is too large.",
    );
  }

  const secret = input.secretForAccessKey(accessKeyId);
  if (!secret) {
    return fail(
      403,
      "InvalidAccessKeyId",
      "The AWS Access Key Id you provided does not exist in our records.",
    );
  }

  const signedHeaderNames = signedHeadersRaw
    .split(";")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (signedHeaderNames.length === 0 || !signedHeaderNames.includes("host")) {
    return fail(
      400,
      "AuthorizationHeaderMalformed",
      "The signed headers must include host.",
    );
  }
  const signedHeaders = signedHeaderNames.join(";");
  let canonicalHeaders = "";
  for (const name of signedHeaderNames) {
    let value = headers.get(name);
    if (value === null && name === "host") value = parsedUrl.host;
    if (value === null) {
      return fail(
        400,
        "AuthorizationHeaderMalformed",
        `Signed header '${name}' is missing from the request.`,
      );
    }
    canonicalHeaders += `${name}:${canonicalHeaderValue(value)}\n`;
  }

  let payloadHash: string;
  if (presigned) {
    const signedContentHash =
      signedHeaderNames.includes("x-amz-content-sha256") &&
      headers.get("x-amz-content-sha256");
    payloadHash = signedContentHash || "UNSIGNED-PAYLOAD";
  } else {
    const headerHash = headers.get("x-amz-content-sha256")?.trim();
    if (headerHash) {
      payloadHash = headerHash;
    } else if (
      method === "GET" ||
      method === "HEAD" ||
      method === "DELETE" ||
      method === "OPTIONS"
    ) {
      payloadHash = EMPTY_SHA256;
    } else {
      return fail(
        400,
        "InvalidRequest",
        "x-amz-content-sha256 header is required for this request.",
      );
    }
  }

  const normalizedPayloadHash = payloadHash.toLowerCase();
  if (normalizedPayloadHash.startsWith("streaming-aws4-")) {
    return fail(
      501,
      "NotImplemented",
      "Signed streaming payloads are not supported by this S3 endpoint.",
    );
  }
  const allowedPayload =
    normalizedPayloadHash === "unsigned-payload" ||
    normalizedPayloadHash === "streaming-unsigned-payload-trailer" ||
    /^[0-9a-f]{64}$/.test(normalizedPayloadHash);
  if (!allowedPayload) {
    return fail(
      400,
      "InvalidArgument",
      "The x-amz-content-sha256 header value is not supported.",
    );
  }

  const canonicalQuery = canonicalQueryString(rawQuery, presigned);
  const expectedSignature = s3Signature({
    secretAccessKey: secret,
    method,
    canonicalUri: rawPath || "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
    amzDate,
    date,
    region,
  });
  if (!timingSafeHexEqual(expectedSignature, signature)) {
    return fail(
      403,
      "SignatureDoesNotMatch",
      "The request signature we calculated does not match the signature you provided.",
    );
  }

  return {
    ok: true,
    accessKeyId,
    presigned,
    payloadHash,
    ...(expires !== undefined ? { expiresAt: timestamp + expires } : {}),
  };
}
