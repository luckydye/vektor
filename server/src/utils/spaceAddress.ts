import { config } from "#config";

/** First path segments the app answers itself, reserved on every server. */
export const instancePaths: readonly string[] = [
  "404",
  "desktop-login",
  "docs",
  "login",
  "new",
  "spaces",
  "api",
  ".well-known",
  "metrics",
  "assets",
  "onboarding",
  "favicon.ico",
  "robots.txt",
  "manifest.json",
  "manifest.dev.json",
  "sw.js",
  "llms.txt",
  "favicon_dark.png",
  "favicon_light.png",
  "favicon_dev.png",
  "180x180.png",
  "180x180_dev.png",
  "192x192.png",
  "192x192_dev.png",
  "512x512.png",
  "512x512_dev.png",
];

export function isInstancePath(segment: string): boolean {
  return instancePaths.includes(segment.toLowerCase());
}

/** The domain whose subdomains are the spaces; null where a space is a path of the site. */
export function spacesDomain(): string | null {
  return config().SPACES_DOMAIN?.trim().toLowerCase() || null;
}

/** An address of the site itself, for pages that belong to no space. */
export function siteUrl(path: string): string {
  if (!spacesDomain()) return path;
  // Joined, not resolved: a path like `//other.site` would lead away.
  return new URL(`${new URL(config().SITE_URL ?? "").origin}${path}`).href;
}

/** The space a host is the address of; null for the site itself. */
export function spaceSlugOfHost(host: string | null | undefined): string | null {
  const domain = spacesDomain();
  if (!domain || !host) return null;
  const { hostname } = new URL(`http://${host}`);
  if (!hostname.endsWith(`.${domain}`)) return null;
  if (hostname === new URL(siteUrl("/")).hostname) return null;
  return hostname.slice(0, -domain.length - 1);
}

/** A path within a space, for links between its own pages. */
export function spacePath(spaceSlug: string | null | undefined, path: string): string {
  if (!spaceSlug || spacesDomain()) return path;
  return `/${spaceSlug}${path}`;
}

/** The address of a page of a space, for links from outside of it. */
export function spaceUrl(spaceSlug: string, path: string): string {
  const domain = spacesDomain();
  if (!domain) return spacePath(spaceSlug, path);
  const url = new URL(siteUrl("/"));
  url.hostname = `${spaceSlug}.${domain}`;
  return new URL(`${url.origin}${path}`).href;
}

/** The space of the page the browser shows. */
export function currentSpaceSlug(): string | null {
  const { host, pathname } = window.location;
  return spaceSlugOfHost(host) ?? pathname.split("/").filter(Boolean)[0] ?? null;
}

const SOCKET_OR_API_PATH = /^\/(?:api|events|screens|nodes)(?:\/|$)/;

/** What a request to a space's own host asks for, in the form with the space in the path. */
export function withSpaceInPath(url: URL): URL {
  const slug = spaceSlugOfHost(url.host);
  if (!slug || SOCKET_OR_API_PATH.test(url.pathname)) return url;
  const first = url.pathname.split("/")[1];
  if (first && first !== "new" && isInstancePath(first)) return url;
  const rewritten = new URL(url);
  rewritten.pathname = `/${slug}${url.pathname}`;
  return rewritten;
}
