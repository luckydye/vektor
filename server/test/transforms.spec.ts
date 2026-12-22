import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getNativeImage } from "#platform/bun/native.ts";
import { withTransformParams } from "#files/transformUrl.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const native = await getNativeImage();
if (!native) {
  throw new Error(
    "native image addon unavailable — run: cd native/image && bun run build",
  );
}

function meta(buf: Buffer) {
  return native.metadata(buf);
}


describe("withTransformParams", () => {
  const uploadUrl = "/api/v1/spaces/space_1/uploads/ab/abc123.jpg";

  it("appends params to an internal upload URL", () => {
    const result = withTransformParams(uploadUrl, { w: 1600, format: "webp", q: 85 });
    expect(result).toBe(`${uploadUrl}?w=1600&format=webp&q=85`);
  });

  it("appends params to an absolute internal upload URL", () => {
    const absoluteUrl = `https://vektor.example${uploadUrl}`;
    const result = withTransformParams(absoluteUrl, { w: 1600, format: "webp", q: 85 });
    expect(result).toBe(`${absoluteUrl}?w=1600&format=webp&q=85`);
  });

  it("returns external URLs unchanged", () => {
    const ext = "https://example.com/photo.jpg";
    expect(withTransformParams(ext, { w: 1600 })).toBe(ext);
  });

  it("returns SVG URLs unchanged (not transformable)", () => {
    const svg = "/api/v1/spaces/space_1/uploads/ab/abc123.svg";
    expect(withTransformParams(svg, { w: 1600, format: "webp" })).toBe(svg);
  });

  it("returns non-image upload URLs unchanged", () => {
    const pdf = "/api/v1/spaces/space_1/uploads/ab/abc123.pdf";
    expect(withTransformParams(pdf, { w: 1600 })).toBe(pdf);
  });

  it("omits params with no values provided", () => {
    const result = withTransformParams(uploadUrl, {});
    expect(result).toBe(uploadUrl);
  });

  it("only includes params that are set", () => {
    const result = withTransformParams(uploadUrl, { format: "webp" });
    expect(result).toBe(`${uploadUrl}?format=webp`);
  });
});


const PORT = 7483;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let spaceId: string;

let testPngBuffer: Buffer;

async function apiJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await apiRequest(path, options);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`${options.method ?? "GET"} ${path} → ${res.status}: ${body}`);
  }
  return res.json() as Promise<T>;
}

async function uploadFile(
  sid: string,
  filename: string,
  buffer: Buffer,
  mime: string,
): Promise<string> {
  const res = await fetch(
    `${BASE_URL}/api/v1/spaces/${sid}/uploads?filename=${encodeURIComponent(filename)}`,
    {
      method: "POST",
      headers: { "Content-Type": mime },
      body: buffer,
    },
  );
  if (!res.ok) throw new Error(`Upload failed: ${res.status} ${await res.text()}`);
  const data = (await res.json()) as { key: string; url: string };
  expect(data.url).toBe(`/api/v1/spaces/${sid}/uploads/${data.key}`);
  return data.key;
}

beforeAll(async () => {
  testPngBuffer = Buffer.from(native.encodeSolid(100, 200, 200, 50, 50, "png", 80));

  serverProcess = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
  });

  await waitForServer(BASE_URL);

  const { space } = await apiJson<{ space: { id: string } }>("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Transform Test", slug: "transform-test" }),
  });
  spaceId = space.id;
});

afterAll(() => {
  serverProcess?.kill();
});

describe("image transforms — integration", () => {
  let imageKey: string;

  beforeAll(async () => {
    imageKey = await uploadFile(spaceId, "test.png", testPngBuffer, "image/png");
  });

  it("serves the original image when no transform params are given", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("image/png");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=3600");

    const buf = Buffer.from(await res.arrayBuffer());
    const m = meta(buf);
    expect(m.width).toBe(100);
    expect(m.height).toBe(200);
  });

  it("snaps ?w=50 to a preset and does not upscale past the original width", async () => {
    const res = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}?w=50`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("image/png");

    const buf = Buffer.from(await res.arrayBuffer());
    const m = meta(buf);
    expect(m.width).toBe(100);
    expect(m.height).toBe(200);
  });

  it("snaps ?h=50 to a preset and preserves aspect ratio", async () => {
    const res = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}?h=50`,
    );
    expect(res.status).toBe(200);

    const buf = Buffer.from(await res.arrayBuffer());
    const m = meta(buf);
    expect(m.height).toBe(160);
    expect(m.width).toBe(80);
  });

  it("converts to webp with ?format=webp", async () => {
    const res = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}?format=webp`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=3600");

    const buf = Buffer.from(await res.arrayBuffer());
    const m = meta(buf);
    expect(m.format).toBe("webp");
  });

  it("does not enlarge the image when ?w exceeds the original width", async () => {
    const res = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}?w=9999`,
    );
    expect(res.status).toBe(200);

    const buf = Buffer.from(await res.arrayBuffer());
    const m = meta(buf);
    expect(m.width).toBeLessThanOrEqual(100);
    expect(m.height).toBeLessThanOrEqual(200);
  });

  it("returns the cached transform on a repeated request (same bytes)", async () => {
    const url = `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}?w=40&format=webp`;

    const first = await fetch(url);
    const firstBytes = Buffer.from(await first.arrayBuffer());

    const second = await fetch(url);
    const secondBytes = Buffer.from(await second.arrayBuffer());

    expect(second.status).toBe(200);
    expect(secondBytes.equals(firstBytes)).toBe(true);
  });

  it("serves a gif with correct Content-Type when no format conversion is requested", async () => {
    const gifBuffer = Buffer.from(native.encodeSolid(1, 1, 0, 128, 0, "gif", 80));
    const gifKey = await uploadFile(spaceId, "tiny.gif", gifBuffer, "image/gif");

    const res = await fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${gifKey}?w=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("image/gif");
  });

  it("does not advertise Accept-Ranges on transformed responses", async () => {
    const res = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${imageKey}?w=50`,
    );
    expect(res.headers.get("Accept-Ranges")).toBeNull();
  });

  it("stops serving a cached transform once the original is deleted", async () => {
    const image = Buffer.from(native.encodeSolid(30, 30, 10, 20, 30, "png", 80));
    const key = await uploadFile(spaceId, "deleted.png", image, "image/png");
    const url = `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${key}`;

    expect((await fetch(`${url}?format=webp`)).status).toBe(200);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${url}?format=webp`)).status).toBe(404);
  });

  it("ignores transform params for non-image files and serves them as-is", async () => {
    const txtBuffer = Buffer.from("hello world");
    const txtKey = await uploadFile(spaceId, "readme.txt", txtBuffer, "text/plain");

    const res = await fetch(
      `${BASE_URL}/api/v1/spaces/${spaceId}/uploads/${txtKey}?w=100&format=webp`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");

    const body = await res.text();
    expect(body).toBe("hello world");
  });
});
