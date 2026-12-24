import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class SsrfError extends Error {
  constructor(message = "URL host is not allowed") {
    super(message);
    this.name = "SsrfError";
  }
}

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata"]);

const BLOCKED_IPS = new Set(["0.0.0.0", "127.0.0.1", "169.254.169.254", "::1"]);

function ipv4ToInt(ip: string): number {
  const [a, b, c, d] = ip.split(".").map((part) => Number.parseInt(part, 10));
  return (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) >>> 0;
}

function isIPv4InCidr(ip: string, cidr: string): boolean {
  const [range, maskBitsRaw] = cidr.split("/");
  const maskBits = Number.parseInt(maskBitsRaw, 10);
  const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(range) & mask);
}

function expandIPv6(ip: string): string[] {
  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    const prefix = ip.slice(0, lastColon);
    const v4 = ip.slice(lastColon + 1);
    const parts = v4.split(".").map((part) => Number.parseInt(part, 10));
    const high = ((parts[0] << 8) | parts[1]).toString(16);
    const low = ((parts[2] << 8) | parts[3]).toString(16);
    ip = `${prefix}:${high}:${low}`;
  }

  const [leftRaw, rightRaw] = ip.split("::");
  const left = leftRaw ? leftRaw.split(":").filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  const middle = Array.from({ length: Math.max(0, missing) }, () => "0");
  const parts = [...left, ...middle, ...right];
  return parts.map((part) => part.padStart(4, "0"));
}

function isIPv6InCidr(ip: string, cidr: string): boolean {
  const [rangeRaw, maskBitsRaw] = cidr.split("/");
  const maskBits = Number.parseInt(maskBitsRaw, 10);
  const ipParts = expandIPv6(ip);
  const rangeParts = expandIPv6(rangeRaw);

  let bitsRemaining = maskBits;
  for (let i = 0; i < 8; i += 1) {
    if (bitsRemaining <= 0) return true;

    const partMaskBits = Math.min(16, bitsRemaining);
    const mask = partMaskBits === 0 ? 0 : (0xffff << (16 - partMaskBits)) & 0xffff;
    const ipPart = Number.parseInt(ipParts[i], 16);
    const rangePart = Number.parseInt(rangeParts[i], 16);

    if ((ipPart & mask) !== (rangePart & mask)) {
      return false;
    }

    bitsRemaining -= 16;
  }

  return true;
}

export function isPrivateOrBlockedIp(ip: string): boolean {
  if (BLOCKED_IPS.has(ip)) return true;

  if (isIP(ip) === 4) {
    const blockedCidrs = [
      "0.0.0.0/8",
      "10.0.0.0/8",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "198.18.0.0/15",
      "224.0.0.0/4",
      "240.0.0.0/4",
    ];
    return blockedCidrs.some((cidr) => isIPv4InCidr(ip, cidr));
  }

  if (isIP(ip) === 6) {
    const normalized = ip.toLowerCase();

    const blockedCidrs = [
      "::/128",
      "::1/128",
      "fc00::/7",
      "fe80::/10",
      "ff00::/8",
      "2002::/16",
      "64:ff9b:1::/48",
    ];
    if (blockedCidrs.some((cidr) => isIPv6InCidr(normalized, cidr))) return true;

    const ipv4EmbeddingPrefixes = [
      "::/96",
      "::ffff:0:0/96",
      "::ffff:0:0:0/96",
      "64:ff9b::/96",
    ];
    if (ipv4EmbeddingPrefixes.some((cidr) => isIPv6InCidr(normalized, cidr))) {
      const parts = expandIPv6(normalized);
      const high = Number.parseInt(parts[6], 16);
      const low = Number.parseInt(parts[7], 16);
      return isPrivateOrBlockedIp(
        [high >> 8, high & 0xff, low >> 8, low & 0xff].join("."),
      );
    }

    return false;
  }

  return true;
}

export function isLoopbackIp(ip: string): boolean {
  if (isIP(ip) === 4) return isIPv4InCidr(ip, "127.0.0.0/8");
  if (isIP(ip) !== 6) return false;
  const normalized = ip.toLowerCase();
  return (
    isIPv6InCidr(normalized, "::1/128") || isIPv6InCidr(normalized, "::ffff:7f00:0/104")
  );
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return BLOCKED_HOSTNAMES.has(host) || host.endsWith(".internal");
}

export function urlHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

export function parseHttpUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError("Invalid URL provided");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError("Only HTTP(S) URLs are allowed");
  }
  return url;
}

export interface ValidatedUrl {
  url: URL;
  addresses: string[];
}

export type UrlValidator = (url: string) => Promise<ValidatedUrl>;

/** Refuses a URL that names a private host, without looking its name up. */
export function parsePublicUrl(url: string): URL {
  const parsed = parseHttpUrl(url);
  const hostname = urlHostname(parsed);
  if (isBlockedHostname(hostname) || (isIP(hostname) && isPrivateOrBlockedIp(hostname))) {
    throw new SsrfError();
  }
  return parsed;
}

export async function resolvePublicUrl(url: string): Promise<ValidatedUrl> {
  const parsed = parsePublicUrl(url);
  const hostname = urlHostname(parsed);
  if (isIP(hostname)) {
    return { url: parsed, addresses: [] };
  }

  let records: LookupAddress[];
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new SsrfError("Unable to resolve URL host");
  }

  if (records.length === 0) {
    throw new SsrfError("Unable to resolve URL host");
  }

  for (const record of records) {
    if (isPrivateOrBlockedIp(record.address)) {
      throw new SsrfError();
    }
  }

  return { url: parsed, addresses: records.map((record) => record.address) };
}

export async function assertPublicUrl(url: string): Promise<URL> {
  return (await resolvePublicUrl(url)).url;
}

export type ConnectValidated = (
  target: ValidatedUrl,
  init: RequestInit & { redirect: "manual" },
) => Promise<Response>;

export type SafeFetch = (
  url: string,
  init: RequestInit & { method: string },
  validate?: UrlValidator,
) => Promise<Response>;

const MAX_REDIRECTS = 5;

function withLogicalUrl(response: Response, url: string, redirected: boolean): Response {
  Object.defineProperty(response, "url", { value: url, configurable: true });
  if (redirected) {
    Object.defineProperty(response, "redirected", { value: true, configurable: true });
  }
  return response;
}

const CROSS_ORIGIN_HEADERS = ["authorization", "cookie", "proxy-authorization"];

const BODY_HEADERS = [
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
];

function redirectBecomesGet(status: number, method: string): boolean {
  const verb = method.toUpperCase();
  if (status === 303) return verb !== "GET" && verb !== "HEAD";
  return (status === 301 || status === 302) && verb === "POST";
}

export async function safeFetch(
  connect: ConnectValidated,
  url: string,
  init: RequestInit & { method: string },
  validate: UrlValidator = resolvePublicUrl,
): Promise<Response> {
  let target = await validate(url);
  let method = init.method;
  let body = init.body;
  const headers = new Headers(init.headers);

  for (let i = 0; i <= MAX_REDIRECTS; i += 1) {
    const response = await connect(target, {
      ...init,
      method,
      body,
      headers,
      redirect: "manual",
    });
    const location =
      response.status >= 300 && response.status < 400
        ? response.headers.get("location")
        : null;

    if (location) {
      if (init.redirect === "error") throw new SsrfError("Unexpected redirect");
      if (init.redirect !== "manual") {
        if (i === MAX_REDIRECTS) throw new SsrfError("Too many redirects");
        await response.body?.cancel().catch(() => {});

        const next = await validate(new URL(location, target.url).toString());
        if (next.url.origin !== target.url.origin) {
          for (const header of CROSS_ORIGIN_HEADERS) headers.delete(header);
        }
        if (redirectBecomesGet(response.status, method)) {
          method = "GET";
          body = undefined;
          for (const header of BODY_HEADERS) headers.delete(header);
        }
        target = next;
        continue;
      }
    }

    return withLogicalUrl(response, target.url.toString(), i > 0);
  }
  throw new SsrfError("Too many redirects");
}
