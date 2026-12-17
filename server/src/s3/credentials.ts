import { createHmac } from "node:crypto";
import { config } from "#config";

export const DEFAULT_S3_REGION = "us-east-1";
export const S3_ENDPOINT_PATH = "/api/v1/s3";

const MAX_S3_SINGLE_PUT_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_S3_MAX_OBJECT_BYTES = 1024 * 1024 * 1024;

export function s3Region(): string {
  return config().S3_REGION?.trim() || DEFAULT_S3_REGION;
}

export function s3EndpointForRequest(request: Request): string {
  return `${new URL(request.url).origin}${S3_ENDPOINT_PATH}`;
}

export function s3SecretAccessKey(tokenId: string): string | null {
  const secret = config().AUTH_SECRET?.trim();
  if (!secret) return null;
  return createHmac("sha256", secret).update(`vektor-s3:${tokenId}`).digest("hex");
}

export interface S3Credentials {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function s3CredentialsForToken(
  bucket: string,
  tokenId: string,
  endpoint: string,
): S3Credentials | undefined {
  const secretAccessKey = s3SecretAccessKey(tokenId);
  if (!secretAccessKey) return undefined;
  return {
    endpoint,
    region: s3Region(),
    bucket,
    accessKeyId: tokenId,
    secretAccessKey,
  };
}

export function maxS3ObjectBytes(): number {
  const raw = config().S3_MAX_OBJECT_BYTES?.trim();
  if (!raw) return DEFAULT_S3_MAX_OBJECT_BYTES;
  if (!/^\d+$/.test(raw)) return DEFAULT_S3_MAX_OBJECT_BYTES;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return DEFAULT_S3_MAX_OBJECT_BYTES;
  }
  return Math.min(parsed, MAX_S3_SINGLE_PUT_BYTES);
}
