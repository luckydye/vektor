import { createHash } from "node:crypto";
import { awsUriEncode, canonicalQueryString, s3Signature } from "#s3/sigv4.ts";

export interface TestS3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

function amzTimestamp(date: Date): { stamp: string; date: string } {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return { stamp, date: stamp.slice(0, 8) };
}

export function signHeaderRequest(input: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  credentials: TestS3Credentials;
  now?: Date;
  payloadHash?: string;
}): Headers {
  const url = new URL(input.url);
  const { stamp, date } = amzTimestamp(input.now ?? new Date());
  const region = input.credentials.region ?? "us-east-1";
  const payloadHash =
    input.payloadHash ??
    createHash("sha256")
      .update(
        typeof input.body === "string"
          ? Buffer.from(input.body)
          : (input.body ?? Buffer.alloc(0)),
      )
      .digest("hex");

  const headers = new Headers({
    host: url.host,
    "x-amz-date": stamp,
    "x-amz-content-sha256": payloadHash,
    ...input.headers,
  });

  const names = [...new Set([...headers.keys()].map((name) => name.toLowerCase()))]
    .filter((name) => name !== "authorization")
    .sort();
  const canonicalHeaders = names
    .map((name) => `${name}:${(headers.get(name) ?? "").trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");
  const signature = s3Signature({
    secretAccessKey: input.credentials.secretAccessKey,
    method: input.method,
    canonicalUri: url.pathname || "/",
    canonicalQuery: canonicalQueryString(url.search.slice(1)),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
    amzDate: stamp,
    date,
    region,
  });

  headers.set(
    "authorization",
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${date}/${region}/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  return headers;
}

export function presignGetOrPut(input: {
  method: "GET" | "HEAD" | "PUT" | "DELETE";
  url: string;
  credentials: TestS3Credentials;
  expiresIn?: number;
  now?: Date;
}): string {
  const url = new URL(input.url);
  const { stamp, date } = amzTimestamp(input.now ?? new Date());
  const region = input.credentials.region ?? "us-east-1";
  const expires = input.expiresIn ?? 300;
  const credential = `${input.credentials.accessKeyId}/${date}/${region}/s3/aws4_request`;
  const params: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", credential],
    ["X-Amz-Date", stamp],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", "host"],
    ...url.searchParams.entries(),
  ];
  const encoded = params
    .map(([key, value]) => [awsUriEncode(key), awsUriEncode(value)] as const)
    .sort(([ak, av], [bk, bv]) =>
      ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1,
    );
  const canonicalQuery = encoded.map(([key, value]) => `${key}=${value}`).join("&");
  const signature = s3Signature({
    secretAccessKey: input.credentials.secretAccessKey,
    method: input.method,
    canonicalUri: url.pathname || "/",
    canonicalQuery,
    canonicalHeaders: `host:${url.host}\n`,
    signedHeaders: "host",
    payloadHash: "UNSIGNED-PAYLOAD",
    amzDate: stamp,
    date,
    region,
  });
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
