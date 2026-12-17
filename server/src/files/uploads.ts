const SAFE_UPLOAD_ID_PART = /^[a-zA-Z0-9_-]+$/;
const SAFE_UPLOAD_PATH_PART = /^[a-zA-Z0-9._-]+$/;

export function isSafeUploadIdPart(value: string): boolean {
  return SAFE_UPLOAD_ID_PART.test(value);
}

export const RESERVED_UPLOAD_PREFIXES = ["s3"] as const;

export function isReservedUploadPath(value: string): boolean {
  return RESERVED_UPLOAD_PREFIXES.some(
    (prefix) => value === prefix || value.startsWith(`${prefix}/`),
  );
}

export function isSafeUploadPath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\")) {
    return false;
  }

  return value
    .split("/")
    .every((part) => part !== "." && part !== ".." && SAFE_UPLOAD_PATH_PART.test(part));
}

export function uploadKeyFromUrl(
  spaceId: string,
  url: string | undefined,
): string | null {
  if (!url) return null;

  let pathname: string;
  try {
    pathname = new URL(url, "http://localhost").pathname;
  } catch {
    return null;
  }

  const prefix = `/api/v1/spaces/${encodeURIComponent(spaceId)}/uploads/`;
  if (!pathname.startsWith(prefix)) return null;

  let key: string;
  try {
    key = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return null;
  }
  return isSafeUploadPath(key) ? key : null;
}
