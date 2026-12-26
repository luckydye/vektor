import { describe, expect, it } from "vitest";
import { uploadKeyFromUrl } from "#core/native/addon.ts";
import {
  getUploadImageAspectRatio,
  getUploadImageDimensions,
} from "#files/imageDimensions.ts";
import { services } from "./helpers/services.ts";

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
      await getUploadImageAspectRatio(
        services.authDb,
        "space_1",
        "https://example.com/photo.jpg",
      ),
    ).toBeNull();
    expect(
      await getUploadImageAspectRatio(services.authDb, "space_1", undefined),
    ).toBeNull();
    expect(
      await getUploadImageDimensions(services.authDb, "space_1", "/not/an/upload/url"),
    ).toBeNull();
  });
});
