import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSessionApiRequest,
  createTestUser,
  startTestServer,
  type TestServerProcess,
  type TestUserSession,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";
import {
  presignGetOrPut,
  signHeaderRequest,
  type TestS3Credentials,
} from "./helpers/sigv4Signer.ts";

const PORT = 7601;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createSessionApiRequest(BASE_URL);
const REGION = "us-east-1";
const SECRET = process.env.AUTH_SECRET ?? "s3-api-test-secret-do-not-use";

interface CreatedToken {
  id: string;
  token: string;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
}

interface Fixture {
  owner: TestUserSession;
  spaceId: string;
  spaceSlug: string;
  documentId: string;
  editor: CreatedToken;
  viewer: CreatedToken;
  documentToken: CreatedToken;
}

let serverProcess: TestServerProcess;
let fixture: Fixture;

function credentialsOf(token: CreatedToken): TestS3Credentials {
  return {
    accessKeyId: token.s3.accessKeyId,
    secretAccessKey: token.s3.secretAccessKey,
    region: REGION,
  };
}

function bucketUrl(key?: string): string {
  const base = `${BASE_URL}/api/v1/s3/${fixture.spaceSlug}`;
  if (!key) return base;
  return `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

function signedFetch(
  credentials: TestS3Credentials,
  method: string,
  url: string,
  options: {
    headers?: Record<string, string>;
    body?: Uint8Array | string;
    payloadHash?: string;
    now?: Date;
  } = {},
): Promise<Response> {
  const headers = signHeaderRequest({
    method,
    url,
    headers: options.headers,
    body: options.body,
    credentials,
    payloadHash: options.payloadHash,
    now: options.now,
  });
  return fetch(url, {
    method,
    headers,
    body: options.body as BodyInit | undefined,
  });
}

function xmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match?.[1];
}

function errorCode(xml: string): string | undefined {
  return xmlTag(xml, "Code");
}

function parseListXml(xml: string) {
  const contents = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(
    (match) => ({
      key: xmlTag(match[1], "Key") ?? "",
      size: Number(xmlTag(match[1], "Size") ?? 0),
    }),
  );
  const commonPrefixes = [
    ...xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g),
  ].map((match) => xmlTag(match[1], "Prefix") ?? "");
  return {
    contents,
    commonPrefixes,
    keyCount: Number(xmlTag(xml, "KeyCount")),
    maxKeys: Number(xmlTag(xml, "MaxKeys")),
    isTruncated: xmlTag(xml, "IsTruncated") === "true",
    nextContinuationToken: xmlTag(xml, "NextContinuationToken"),
    prefix: xmlTag(xml, "Prefix"),
  };
}

async function createSpaceToken(
  sessionToken: string,
  spaceId: string,
  body: { name: string; permission: string; resourceType?: string; resourceId?: string },
): Promise<CreatedToken> {
  const response = await apiRequest(
    `/api/v1/spaces/${spaceId}/access-tokens`,
    sessionToken,
    {
      method: "POST",
      body: JSON.stringify({
        resourceType: body.resourceType ?? "space",
        resourceId: body.resourceId ?? spaceId,
        ...body,
      }),
    },
  );
  expect(response.status).toBe(201);
  return (await response.json()) as CreatedToken;
}

function awsChunkedBody(payload: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${payload.length.toString(16)}\r\n`),
    payload,
    Buffer.from("\r\n0\r\nx-amz-checksum-crc32:AAAAAA==\r\n\r\n"),
  ]);
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_EMAIL_AUTH: "1",
    VEKTOR_API_ONLY: "1",
    AUTH_SECRET: SECRET,
    VEKTOR_S3_REGION: REGION,
    VEKTOR_S3_MAX_OBJECT_BYTES: "2048",
  });
  await waitForServer(BASE_URL);

  const owner = await createTestUser(BASE_URL, "S3 Owner", "test-s3");
  const spaceResponse = await apiRequest("/api/v1/spaces", owner.token, {
    method: "POST",
    body: JSON.stringify({
      name: "S3 API Space",
      slug: `s3-api-${Date.now()}`,
    }),
  });
  expect(spaceResponse.status).toBe(201);
  const space = (await spaceResponse.json()).space as {
    id: string;
    slug: string;
  };

  const documentResponse = await apiRequest(
    `/api/v1/spaces/${space.id}/documents`,
    owner.token,
    {
      method: "POST",
      body: JSON.stringify({
        content: "<p>Shared document</p>",
        properties: { title: "Shared document" },
      }),
    },
  );
  expect(documentResponse.status).toBe(201);
  const document = (await documentResponse.json()).document as { id: string };

  const editor = await createSpaceToken(owner.token, space.id, {
    name: "S3 editor",
    permission: "editor",
  });
  const viewer = await createSpaceToken(owner.token, space.id, {
    name: "S3 viewer",
    permission: "viewer",
  });
  const documentToken = await createSpaceToken(owner.token, space.id, {
    name: "S3 document scoped",
    resourceType: "document",
    resourceId: document.id,
    permission: "viewer",
  });

  fixture = {
    owner: owner,
    spaceId: space.id,
    spaceSlug: space.slug,
    documentId: document.id,
    editor,
    viewer,
    documentToken,
  };
}, 60_000);

afterAll(() => {
  serverProcess?.kill();
});

describe("S3-compatible API", () => {
  it("returns S3 credentials with access tokens and derives the secret from AUTH_SECRET", async () => {
    expect(fixture.editor.s3).toMatchObject({
      endpoint: `${BASE_URL}/api/v1/s3`,
      region: REGION,
      bucket: fixture.spaceSlug,
      accessKeyId: fixture.editor.id,
    });
    expect(fixture.editor.s3.secretAccessKey).toBe(
      createHmac("sha256", SECRET)
        .update(`vektor-s3:${fixture.editor.id}`)
        .digest("hex"),
    );

    const personal = await apiRequest("/api/v1/access-tokens", fixture.owner.token, {
      method: "POST",
      body: JSON.stringify({
        name: "S3 personal",
        spaceId: fixture.spaceId,
      }),
    });
    expect(personal.status).toBe(201);
    const created = (await personal.json()) as CreatedToken;
    expect(created.s3).toMatchObject({
      endpoint: `${BASE_URL}/api/v1/s3`,
      bucket: fixture.spaceSlug,
      accessKeyId: created.id,
    });
  });

  it("supports PUT, GET, HEAD, ranged GET and DELETE", async () => {
    const credentials = credentialsOf(fixture.editor);
    const key = "photos/raw/IMG_0001.CR2";
    const body = Buffer.from("RAW-0123456789");

    const put = await signedFetch(credentials, "PUT", bucketUrl(key), {
      headers: { "content-type": "image/x-canon-cr2" },
      body,
    });
    expect(put.status).toBe(200);
    const etag = put.headers.get("etag");
    expect(etag).toMatch(/^".+"$/);

    const got = await signedFetch(credentials, "GET", bucketUrl(key));
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer())).toEqual(body);
    expect(got.headers.get("content-type")).toBe("image/x-canon-cr2");
    expect(got.headers.get("etag")).toBe(etag);
    expect(got.headers.get("accept-ranges")).toBe("bytes");

    const head = await signedFetch(credentials, "HEAD", bucketUrl(key));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(body.byteLength));
    expect(await head.text()).toBe("");

    const ranged = await signedFetch(credentials, "GET", bucketUrl(key), {
      headers: { range: "bytes=0-3" },
    });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("RAW-");
    expect(ranged.headers.get("content-range")).toBe(
      `bytes 0-3/${body.byteLength}`,
    );

    const suffix = await signedFetch(credentials, "GET", bucketUrl(key), {
      headers: { range: "bytes=-4" },
    });
    expect(suffix.status).toBe(206);
    expect(await suffix.text()).toBe("6789");

    const badRange = await signedFetch(credentials, "GET", bucketUrl(key), {
      headers: { range: "bytes=999-1000" },
    });
    expect(badRange.status).toBe(416);
    expect(errorCode(await badRange.text())).toBe("InvalidRange");

    const overwrite = await signedFetch(credentials, "PUT", bucketUrl(key), {
      headers: { "content-type": "text/plain" },
      body: "v2",
    });
    expect(overwrite.status).toBe(200);
    expect(
      await (await signedFetch(credentials, "GET", bucketUrl(key))).text(),
    ).toBe("v2");

    const deleted = await signedFetch(credentials, "DELETE", bucketUrl(key));
    expect(deleted.status).toBe(204);
    const missing = await signedFetch(credentials, "GET", bucketUrl(key));
    expect(missing.status).toBe(404);
    expect(errorCode(await missing.text())).toBe("NoSuchKey");
    expect(
      (await signedFetch(credentials, "DELETE", bucketUrl(key))).status,
    ).toBe(204);
  });

  it("pages ListObjectsV2 with delimiter, common prefixes and continuation tokens", async () => {
    const credentials = credentialsOf(fixture.editor);
    for (const key of [
      "list/a.txt",
      "list/b.txt",
      "list/dir/c.txt",
      "list/dir/d.txt",
      "list/z.txt",
    ]) {
      const response = await signedFetch(credentials, "PUT", bucketUrl(key), {
        body: key,
      });
      expect(response.status).toBe(200);
    }

    const listUrl = (params: Record<string, string>): string => {
      const url = new URL(bucketUrl());
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
      }
      return url.toString();
    };

    const page1 = await signedFetch(
      credentials,
      "GET",
      listUrl({
        "list-type": "2",
        prefix: "list/",
        delimiter: "/",
        "max-keys": "2",
      }),
    );
    expect(page1.status).toBe(200);
    const parsedPage1 = parseListXml(await page1.text());
    expect(parsedPage1.prefix).toBe("list/");
    expect(parsedPage1.maxKeys).toBe(2);
    expect(parsedPage1.keyCount).toBe(2);
    expect(parsedPage1.contents.map((entry) => entry.key)).toEqual([
      "list/a.txt",
      "list/b.txt",
    ]);
    expect(parsedPage1.commonPrefixes).toEqual([]);
    expect(parsedPage1.isTruncated).toBe(true);
    expect(parsedPage1.nextContinuationToken).toBeTruthy();

    const page2 = await signedFetch(
      credentials,
      "GET",
      listUrl({
        "list-type": "2",
        prefix: "list/",
        delimiter: "/",
        "max-keys": "2",
        "continuation-token": parsedPage1.nextContinuationToken as string,
      }),
    );
    expect(page2.status).toBe(200);
    const parsedPage2 = parseListXml(await page2.text());
    expect(parsedPage2.commonPrefixes).toEqual(["list/dir/"]);
    expect(parsedPage2.contents.map((entry) => entry.key)).toEqual(["list/z.txt"]);
    expect(parsedPage2.isTruncated).toBe(false);
    expect(parsedPage2.nextContinuationToken).toBeUndefined();

    const seen: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = await signedFetch(
        credentials,
        "GET",
        listUrl({
          "list-type": "2",
          prefix: "list/",
          delimiter: "/",
          "max-keys": "1",
          ...(token ? { "continuation-token": token } : {}),
        }),
      );
      expect(response.status).toBe(200);
      const parsed = parseListXml(await response.text());
      seen.push(...parsed.contents.map((entry) => entry.key));
      seen.push(...parsed.commonPrefixes);
      if (!parsed.isTruncated) {
        expect(parsed.nextContinuationToken).toBeUndefined();
        break;
      }
      token = parsed.nextContinuationToken;
      expect(token).toBeTruthy();
    }
    expect(seen).toEqual(["list/a.txt", "list/b.txt", "list/dir/", "list/z.txt"]);

    const after = await signedFetch(
      credentials,
      "GET",
      listUrl({
        "list-type": "2",
        prefix: "list/",
        "start-after": "list/a.txt",
        "max-keys": "3",
      }),
    );
    expect(after.status).toBe(200);
    const parsedAfter = parseListXml(await after.text());
    expect(parsedAfter.contents.map((entry) => entry.key)).toEqual([
      "list/b.txt",
      "list/dir/c.txt",
      "list/dir/d.txt",
    ]);
  });

  it("serves presigned GET and PUT URLs and rejects tampered or expired ones", async () => {
    const credentials = credentialsOf(fixture.editor);
    const key = "presign/photo.cr2";
    expect(
      (
        await signedFetch(credentials, "PUT", bucketUrl(key), {
          body: "presigned-body",
        })
      ).status,
    ).toBe(200);

    const getUrl = presignGetOrPut({
      method: "GET",
      url: bucketUrl(key),
      credentials,
    });
    const got = await fetch(getUrl);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("presigned-body");

    const putUrl = presignGetOrPut({
      method: "PUT",
      url: bucketUrl("presign/upload.bin"),
      credentials,
    });
    const put = await fetch(putUrl, { method: "PUT", body: "from-presign" });
    expect(put.status).toBe(200);
    expect(
      await (await signedFetch(credentials, "GET", bucketUrl("presign/upload.bin"))).text(),
    ).toBe("from-presign");

    const tampered = await fetch(`${getUrl}0`);
    expect(tampered.status).toBe(403);
    expect(errorCode(await tampered.text())).toBe("SignatureDoesNotMatch");

    const expiredUrl = presignGetOrPut({
      method: "GET",
      url: bucketUrl(key),
      credentials,
      expiresIn: 60,
      now: new Date(Date.now() - 120_000),
    });
    const expired = await fetch(expiredUrl);
    expect(expired.status).toBe(403);
    expect(errorCode(await expired.text())).toBe("AccessDenied");
  });

  it("enforces unsigned, signature, revocation and ACL rules", async () => {
    const editor = credentialsOf(fixture.editor);
    const viewer = credentialsOf(fixture.viewer);
    const key = "acl/object.txt";
    expect(
      (
        await signedFetch(editor, "PUT", bucketUrl(key), {
          body: "acl-body",
        })
      ).status,
    ).toBe(200);

    const unsigned = await fetch(bucketUrl(key));
    expect(unsigned.status).toBe(403);
    expect(errorCode(await unsigned.text())).toBe("AccessDenied");

    const wrongSecret = await signedFetch(
      { ...editor, secretAccessKey: "0".repeat(64) },
      "GET",
      bucketUrl(key),
    );
    expect(wrongSecret.status).toBe(403);
    expect(errorCode(await wrongSecret.text())).toBe("SignatureDoesNotMatch");

    expect((await signedFetch(viewer, "GET", bucketUrl(key))).status).toBe(200);
    const viewerPut = await signedFetch(viewer, "PUT", bucketUrl("acl/viewer.txt"), {
      body: "no",
    });
    expect(viewerPut.status).toBe(403);
    expect(errorCode(await viewerPut.text())).toBe("AccessDenied");

    const documentScoped = credentialsOf(fixture.documentToken);
    const scoped = await signedFetch(documentScoped, "GET", bucketUrl(key));
    expect(scoped.status).toBe(403);
    expect(errorCode(await scoped.text())).toBe("AccessDenied");

    const revoked = await createSpaceToken(fixture.owner.token, fixture.spaceId, {
      name: "S3 revoked",
      permission: "viewer",
    });
    const revoke = await apiRequest(
      `/api/v1/access-tokens/${revoked.id}?space=${fixture.spaceId}`,
      fixture.owner.token,
      { method: "PATCH" },
    );
    expect(revoke.status).toBe(200);
    const revokedResponse = await signedFetch(
      credentialsOf(revoked),
      "GET",
      bucketUrl(key),
    );
    expect(revokedResponse.status).toBe(403);
    expect(errorCode(await revokedResponse.text())).toBe("InvalidAccessKeyId");

    const noBucket = await signedFetch(
      editor,
      "GET",
      `${BASE_URL}/api/v1/s3/no-such-bucket/key`,
    );
    expect(noBucket.status).toBe(404);
    expect(errorCode(await noBucket.text())).toBe("NoSuchBucket");
  });

  it("handles unsigned aws-chunked trailers, checks SHA-256 and payload limits", async () => {
    const credentials = credentialsOf(fixture.editor);
    const payload = Buffer.from("chunked-payload-body");
    const chunkedKey = "chunked/file.txt";
    const chunked = await signedFetch(credentials, "PUT", bucketUrl(chunkedKey), {
      headers: {
        "content-encoding": "aws-chunked",
        "content-type": "text/plain",
        "x-amz-content-sha256": "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
        "x-amz-trailer": "x-amz-checksum-crc32",
      },
      body: awsChunkedBody(payload),
      payloadHash: "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
    });
    expect(chunked.status).toBe(200);
    expect(
      await (await signedFetch(credentials, "GET", bucketUrl(chunkedKey))).text(),
    ).toBe(payload.toString());

    const mismatch = await signedFetch(credentials, "PUT", bucketUrl("bad/hash.txt"), {
      body: "abc",
      payloadHash: "0".repeat(64),
      headers: { "x-amz-content-sha256": "0".repeat(64) },
    });
    expect(mismatch.status).toBe(400);
    expect(errorCode(await mismatch.text())).toBe("XAmzContentSHA256Mismatch");
    expect(
      (await signedFetch(credentials, "GET", bucketUrl("bad/hash.txt"))).status,
    ).toBe(404);

    const signedStreaming = await signedFetch(
      credentials,
      "PUT",
      bucketUrl("streaming/key"),
      {
        body: "x",
        payloadHash: "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        headers: { "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD" },
      },
    );
    expect(signedStreaming.status).toBe(501);
    expect(errorCode(await signedStreaming.text())).toBe("NotImplemented");

    const sessionToken = await signedFetch(credentials, "GET", bucketUrl(chunkedKey), {
      headers: { "x-amz-security-token": "session-token" },
    });
    expect(sessionToken.status).toBe(501);
    expect(errorCode(await sessionToken.text())).toBe("NotImplemented");

    const tooLarge = await signedFetch(credentials, "PUT", bucketUrl("big/file.bin"), {
      body: Buffer.alloc(2049, 1),
    });
    expect(tooLarge.status).toBe(400);
    expect(errorCode(await tooLarge.text())).toBe("EntityTooLarge");
    expect(
      (await signedFetch(credentials, "GET", bucketUrl("big/file.bin"))).status,
    ).toBe(404);
  });

  it("works with the Bun S3Client against the endpoint", async () => {
    const client = new Bun.S3Client({
      bucket: fixture.spaceSlug,
      endpoint: `${BASE_URL}/api/v1/s3`,
      region: REGION,
      accessKeyId: fixture.editor.s3.accessKeyId,
      secretAccessKey: fixture.editor.s3.secretAccessKey,
    });
    const key = "client/compat.txt";
    const file = client.file(key);
    const put = await file.write("client-body", { type: "text/plain" });
    expect(put).toBeGreaterThan(0);
    expect(await file.text()).toBe("client-body");

    const listed = await client.list({ prefix: "client/" });
    expect((listed.contents ?? []).map((object) => object.key)).toEqual([key]);

    const presigned = file.presign({ method: "GET", expiresIn: 120 });
    const got = await fetch(presigned);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("client-body");

    await file.delete();
    expect(await file.exists()).toBe(false);
  });

  it("returns 501 for unsupported operations and isolates the s3/ prefix from uploads", async () => {
    const credentials = credentialsOf(fixture.editor);

    const createBucket = await signedFetch(credentials, "PUT", bucketUrl());
    expect(createBucket.status).toBe(501);
    expect(errorCode(await createBucket.text())).toBe("NotImplemented");

    const deleteBucket = await signedFetch(credentials, "DELETE", bucketUrl());
    expect(deleteBucket.status).toBe(501);
    expect(errorCode(await deleteBucket.text())).toBe("NotImplemented");

    const versioning = await signedFetch(
      credentials,
      "GET",
      `${bucketUrl()}?versioning`,
    );
    expect(versioning.status).toBe(501);
    expect(errorCode(await versioning.text())).toBe("NotImplemented");

    const listBuckets = await signedFetch(
      credentials,
      "GET",
      `${BASE_URL}/api/v1/s3`,
    );
    expect(listBuckets.status).toBe(501);
    expect(errorCode(await listBuckets.text())).toBe("NotImplemented");

    const copy = await signedFetch(credentials, "PUT", bucketUrl("copy/dest.txt"), {
      headers: { "x-amz-copy-source": `/${fixture.spaceSlug}/acl/object.txt` },
    });
    expect(copy.status).toBe(501);
    expect(errorCode(await copy.text())).toBe("NotImplemented");

    const versionedGet = await signedFetch(
      credentials,
      "GET",
      `${bucketUrl("acl/object.txt")}?versionId=abc`,
    );
    expect(versionedGet.status).toBe(501);
    expect(errorCode(await versionedGet.text())).toBe("NotImplemented");

    const multipart = await signedFetch(
      credentials,
      "POST",
      `${bucketUrl("multipart/key")}?uploads`,
      { body: "" },
    );
    expect(multipart.status).toBe(501);
    expect(errorCode(await multipart.text())).toBe("NotImplemented");

    const batchDelete = await signedFetch(
      credentials,
      "POST",
      `${bucketUrl()}?delete`,
      { body: "" },
    );
    expect(batchDelete.status).toBe(501);
    expect(errorCode(await batchDelete.text())).toBe("NotImplemented");

    const isolationKey = "isolation/secret.txt";
    expect(
      (
        await signedFetch(credentials, "PUT", bucketUrl(isolationKey), {
          body: "s3-only",
        })
      ).status,
    ).toBe(200);

    const uploads = await apiRequest(
      `/api/v1/spaces/${fixture.spaceId}/uploads`,
      fixture.owner.token,
    );
    expect(uploads.status).toBe(200);
    const listed = (await uploads.json()).files as Array<{ key: string }>;
    expect(listed.some((file) => file.key.startsWith("s3/"))).toBe(false);

    const directGet = await apiRequest(
      `/api/v1/spaces/${fixture.spaceId}/uploads/s3/${isolationKey}`,
      fixture.owner.token,
    );
    expect(directGet.status).toBe(404);
    expect(await directGet.text()).not.toContain("s3-only");

    const directDelete = await apiRequest(
      `/api/v1/spaces/${fixture.spaceId}/uploads/s3/${isolationKey}`,
      fixture.owner.token,
      { method: "DELETE" },
    );
    expect(directDelete.status).toBe(404);
    expect(
      (
        await signedFetch(credentials, "GET", bucketUrl(isolationKey))
      ).status,
    ).toBe(200);
  });
});
