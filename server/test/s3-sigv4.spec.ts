import { describe, expect, it } from "vitest";
import { checkTokenRateLimit, RateLimiter } from "#api/rateLimit.ts";
import { verifyS3Auth } from "#s3/sigv4.ts";
import { presignGetOrPut } from "./helpers/sigv4Signer.ts";

const AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const AWS_TIME = Date.UTC(2013, 4, 24) / 1000;

function awsSecretResolver(accessKeyId: string): string | null {
  return accessKeyId === AWS_ACCESS_KEY_ID ? AWS_SECRET_ACCESS_KEY : null;
}

describe("S3 SigV4 verifier", () => {
  it("accepts the AWS documentation GET object header signature vector", () => {
    const headers = new Headers({
      Host: "examplebucket.s3.amazonaws.com",
      Range: "bytes=0-9",
      "x-amz-content-sha256":
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "x-amz-date": "20130524T000000Z",
      Authorization:
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    });

    const result = verifyS3Auth({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers,
      region: "us-east-1",
      secretForAccessKey: awsSecretResolver,
      nowSeconds: AWS_TIME,
    });

    expect(result).toEqual({
      ok: true,
      accessKeyId: AWS_ACCESS_KEY_ID,
      presigned: false,
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
  });

  it("accepts the AWS documentation presigned GET query signature vector", () => {
    const url =
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404";

    const result = verifyS3Auth({
      method: "GET",
      url,
      headers: new Headers({ Host: "examplebucket.s3.amazonaws.com" }),
      region: "us-east-1",
      secretForAccessKey: awsSecretResolver,
      nowSeconds: AWS_TIME,
    });

    expect(result).toMatchObject({
      ok: true,
      accessKeyId: AWS_ACCESS_KEY_ID,
      presigned: true,
      payloadHash: "UNSIGNED-PAYLOAD",
    });
  });

  it("rejects a tampered signature and an expired presigned URL", () => {
    const headers = new Headers({
      Host: "examplebucket.s3.amazonaws.com",
      "x-amz-content-sha256":
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "x-amz-date": "20130524T000000Z",
      Authorization:
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=0000000000000000000000000000000000000000000000000000000000000000",
    });
    expect(
      verifyS3Auth({
        method: "GET",
        url: "https://examplebucket.s3.amazonaws.com/test.txt",
        headers,
        region: "us-east-1",
        secretForAccessKey: awsSecretResolver,
        nowSeconds: AWS_TIME,
      }),
    ).toMatchObject({ ok: false, code: "SignatureDoesNotMatch", status: 403 });

    const presignedUrl = presignGetOrPut({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      credentials: {
        accessKeyId: AWS_ACCESS_KEY_ID,
        secretAccessKey: AWS_SECRET_ACCESS_KEY,
      },
      expiresIn: 60,
      now: new Date(AWS_TIME * 1000),
    });
    expect(
      verifyS3Auth({
        method: "GET",
        url: presignedUrl,
        headers: new Headers({ Host: "examplebucket.s3.amazonaws.com" }),
        region: "us-east-1",
        secretForAccessKey: awsSecretResolver,
        nowSeconds: AWS_TIME + 120,
      }),
    ).toMatchObject({ ok: false, code: "AccessDenied", status: 403 });
  });

  it("rejects unsigned requests, session tokens and signed streaming payloads", () => {
    const unsigned = verifyS3Auth({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers: new Headers(),
      region: "us-east-1",
      secretForAccessKey: awsSecretResolver,
      nowSeconds: AWS_TIME,
    });
    expect(unsigned).toMatchObject({ ok: false, code: "AccessDenied", status: 403 });

    const session = verifyS3Auth({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers: new Headers({ "x-amz-security-token": "session-token" }),
      region: "us-east-1",
      secretForAccessKey: awsSecretResolver,
      nowSeconds: AWS_TIME,
    });
    expect(session).toMatchObject({ ok: false, code: "NotImplemented", status: 501 });

    const streaming = verifyS3Auth({
      method: "PUT",
      url: "https://examplebucket.s3.amazonaws.com/key",
      headers: new Headers({
        "x-amz-date": "20130524T000000Z",
        "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        Authorization:
          "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=0000000000000000000000000000000000000000000000000000000000000000",
      }),
      region: "us-east-1",
      secretForAccessKey: awsSecretResolver,
      nowSeconds: AWS_TIME,
    });
    expect(streaming).toMatchObject({ ok: false, code: "NotImplemented", status: 501 });
  });
});

describe("S3 token rate limit", () => {
  it("uses the authenticated default keyed by access token id", () => {
    const previousEnabled = process.env.VEKTOR_RATE_LIMIT;
    const previousMax = process.env.VEKTOR_RATE_LIMIT_MAX;
    process.env.VEKTOR_RATE_LIMIT = "1";
    process.env.VEKTOR_RATE_LIMIT_MAX = "1";
    try {
      const limiter = new RateLimiter();
      const first = checkTokenRateLimit(
        {
          tokenId: "token_test",
          pattern: "/api/v1/s3/[bucket]/[...path]",
          method: "GET",
        },
        limiter,
      );
      expect(first?.allowed).toBe(true);
      expect(first?.key).toBe("user:token_test");
      expect(first?.remaining).toBe(9);

      for (let i = 0; i < 9; i++) {
        expect(
          checkTokenRateLimit(
            {
              tokenId: "token_test",
              pattern: "/api/v1/s3/[bucket]/[...path]",
              method: "GET",
            },
            limiter,
          )?.allowed,
        ).toBe(true);
      }
      const denied = checkTokenRateLimit(
        {
          tokenId: "token_test",
          pattern: "/api/v1/s3/[bucket]/[...path]",
          method: "GET",
        },
        limiter,
      );
      expect(denied?.allowed).toBe(false);
    } finally {
      if (previousEnabled === undefined) delete process.env.VEKTOR_RATE_LIMIT;
      else process.env.VEKTOR_RATE_LIMIT = previousEnabled;
      if (previousMax === undefined) delete process.env.VEKTOR_RATE_LIMIT_MAX;
      else process.env.VEKTOR_RATE_LIMIT_MAX = previousMax;
    }
  });
});
