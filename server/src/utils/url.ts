export function toBase64Url(input: Buffer): string {
  return input
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function appendQueryParams(path: string, params: Record<string, string>): string {
  const [pathname, existingQuery = ""] = path.split("?", 2);
  const query = new URLSearchParams(existingQuery);

  for (const [key, value] of Object.entries(params)) {
    query.set(key, value);
  }

  const queryString = query.toString();
  return queryString ? `${pathname}?${queryString}` : pathname;
}

const redirectPathBase = new URL("https://vektor.invalid");

export function normalizeRedirectPath(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const path = value.trim();
  if (!path.startsWith("/")) {
    return null;
  }

  let resolved: URL;
  try {
    resolved = new URL(path, redirectPathBase);
  } catch {
    return null;
  }
  if (resolved.origin !== redirectPathBase.origin) {
    return null;
  }

  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}
