import { describe, expect, it } from "vitest";
import { getUploadImageAspectRatio, getUploadImageDimensions } from "#db/space/files.ts";
import { readImageDimensions } from "#files/imageDimensions.ts";
import { getNativeImage } from "#platform/bun/native.ts";
import { uploadKeyFromUrl } from "#files/uploads.ts";
import { platform } from "./helpers/platform.ts";

const native = await getNativeImage();
if (!native) {
  throw new Error(
    "native image addon unavailable — run: cd native/image && bun run build",
  );
}


describe("readImageDimensions", () => {
  for (const format of ["png", "jpeg", "webp", "gif"]) {
    it(`matches the native decode for ${format}`, () => {
      const buf = Buffer.from(native.encodeSolid(100, 200, 200, 50, 50, format, 80));
      const expected = native.metadata(buf);
      expect(readImageDimensions(buf)).toEqual({
        width: expected.width,
        height: expected.height,
      });
    });
  }

  it("reads lossless WebP (VP8L) dimensions", () => {
    const buf = Buffer.alloc(30);
    buf.write("RIFF", 0, "ascii");
    buf.write("WEBP", 8, "ascii");
    buf.write("VP8L", 12, "ascii");
    buf[20] = 0x2f;
    buf.writeUInt32LE((99 & 0x3fff) | ((199 & 0x3fff) << 14), 21);
    expect(readImageDimensions(buf)).toEqual({ width: 100, height: 200 });
  });

  it("reads extended WebP (VP8X) canvas dimensions", () => {
    const buf = Buffer.alloc(30);
    buf.write("RIFF", 0, "ascii");
    buf.write("WEBP", 8, "ascii");
    buf.write("VP8X", 12, "ascii");
    buf.writeUIntLE(99, 24, 3);
    buf.writeUIntLE(199, 27, 3);
    expect(readImageDimensions(buf)).toEqual({ width: 100, height: 200 });
  });

  it("returns null for unrecognised and truncated buffers", () => {
    expect(readImageDimensions(Buffer.from("not an image at all, really"))).toBeNull();
    expect(readImageDimensions(Buffer.alloc(0))).toBeNull();

    const png = Buffer.from(native.encodeSolid(10, 10, 0, 0, 0, "png", 80));
    expect(readImageDimensions(png.subarray(0, 12))).toBeNull();
  });
});


describe("uploadKeyFromUrl", () => {
  it("extracts the key from a relative upload URL", () => {
    expect(uploadKeyFromUrl("space_1", "/api/v1/spaces/space_1/uploads/ab/abc.png")).toBe(
      "ab/abc.png",
    );
  });

  it("extracts the key from an absolute upload URL with a query string", () => {
    expect(
      uploadKeyFromUrl(
        "space_1",
        "https://vektor.example/api/v1/spaces/space_1/uploads/ab/abc.png?w=640",
      ),
    ).toBe("ab/abc.png");
  });

  it("rejects another space's uploads", () => {
    expect(
      uploadKeyFromUrl("space_1", "/api/v1/spaces/space_2/uploads/ab/abc.png"),
    ).toBeNull();
  });

  it("rejects external URLs and non-upload paths", () => {
    expect(uploadKeyFromUrl("space_1", "https://example.com/photo.jpg")).toBeNull();
    expect(uploadKeyFromUrl("space_1", "/api/v1/spaces/space_1/documents/d1")).toBeNull();
  });

  it("rejects traversal, including percent-encoded", () => {
    expect(
      uploadKeyFromUrl("space_1", "/api/v1/spaces/space_1/uploads/../../secret.png"),
    ).toBeNull();
    expect(
      uploadKeyFromUrl("space_1", "/api/v1/spaces/space_1/uploads/%2e%2e%2fsecret.png"),
    ).toBeNull();
  });

  it("rejects an empty key and missing input", () => {
    expect(uploadKeyFromUrl("space_1", "/api/v1/spaces/space_1/uploads/")).toBeNull();
    expect(uploadKeyFromUrl("space_1", undefined)).toBeNull();
  });
});


describe("upload image dimensions", () => {
  it("returns null for a URL that names no upload", async () => {
    expect(
      await getUploadImageAspectRatio(platform, "space_1", "https://example.com/photo.jpg"),
    ).toBeNull();
    expect(await getUploadImageAspectRatio(platform, "space_1", undefined)).toBeNull();
    expect(await getUploadImageDimensions(platform, "space_1", "/not/an/upload/url")).toBeNull();
  });
});
