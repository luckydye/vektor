import { createHash } from "node:crypto";
import { config } from "#config";
import { verifyJobToken } from "#jobs/jobToken.ts";

interface RateLimitRule {
  max: number;
  windowMs: number;
}

interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  blocked: boolean;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const DEFAULT_MAX = 600;
export const DEFAULT_WINDOW_SECONDS = 60;

export const AUTHENTICATED_WINDOW_FACTOR = 10;

const MAX_TRACKED_KEYS = 50_000;

const EVICTION_BATCH = 5_000;

interface RouteRule extends RateLimitRule {
  pattern: string;
  methods?: readonly string[];
  boundsJobs?: boolean;
  instance?: boolean;
  authenticatedMax?: number;
}

export const SHARE_LINK_ROUTE_PATTERN = "/[spaceSlug]/s/[linkId]";

const ROUTE_RULES: readonly RouteRule[] = [
  {
    pattern: "/api/v1/spaces/[spaceId]/search/rebuild",
    max: 5,
    windowMs: 60 * MINUTE,
    boundsJobs: true,
  },
  { pattern: "/api/v1/chat/completions", max: 30, windowMs: MINUTE, boundsJobs: true },
  { pattern: "/api/v1/chat/acp", max: 30, windowMs: MINUTE, boundsJobs: true },
  {
    pattern: "/api/v1/spaces",
    methods: ["POST"],
    max: 10,
    windowMs: MINUTE,
    instance: true,
    boundsJobs: true,
  },
  { pattern: "/api/v1/spaces/[spaceId]/jobs/run", max: 30, windowMs: MINUTE },
  {
    pattern: "/api/v1/spaces/[spaceId]/workflows/runs",
    methods: ["POST"],
    max: 30,
    windowMs: MINUTE,
  },
  { pattern: "/api/v1/search", max: 60, windowMs: MINUTE },
  { pattern: "/api/v1/url-metadata", max: 120, windowMs: MINUTE },
  { pattern: "/api/v1/proxy-media", max: 120, windowMs: MINUTE },
  {
    pattern: "/api/v1/spaces/[spaceId]/uploads/[...path]",
    max: 300,
    authenticatedMax: 10_000,
    windowMs: MINUTE,
  },
  { pattern: SHARE_LINK_ROUTE_PATTERN, max: 120, windowMs: MINUTE },
];

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) return fallback;
  const value = Number.parseInt(raw, 10);
  return value > 0 ? value : fallback;
}

function isRateLimitEnabled(): boolean {
  const raw = config().RATE_LIMIT;
  return !(raw === "0" || raw === "false");
}

function defaultRateLimitRule(authenticated = false): RateLimitRule {
  const max = positiveInt(config().RATE_LIMIT_MAX, DEFAULT_MAX);
  return {
    max: authenticated ? max * AUTHENTICATED_WINDOW_FACTOR : max,
    windowMs: positiveInt(config().RATE_LIMIT_WINDOW, DEFAULT_WINDOW_SECONDS) * SECOND,
  };
}

function matchRule(pattern: string, method: string, job: boolean): RouteRule | null {
  for (const rule of ROUTE_RULES) {
    if (rule.pattern !== pattern) continue;
    if (rule.methods && !rule.methods.includes(method)) continue;
    if (job && !rule.boundsJobs) return null;
    return rule;
  }
  return null;
}

export function ruleForRoute(
  pattern: string,
  method: string,
  job = false,
  authenticated = false,
): RateLimitRule {
  const rule = matchRule(pattern, method, job);
  if (!rule) return defaultRateLimitRule(authenticated && !job);

  if (!authenticated) return { max: rule.max, windowMs: rule.windowMs };
  if (rule.authenticatedMax !== undefined) {
    return { max: rule.authenticatedMax, windowMs: rule.windowMs };
  }

  const max = rule.boundsJobs ? rule.max : rule.max * AUTHENTICATED_WINDOW_FACTOR;
  return { max, windowMs: rule.windowMs };
}

function windowKey(
  callerKey: string,
  pattern: string,
  method: string,
  job = false,
): string {
  const rule = matchRule(pattern, method, job);
  if (!rule) return `${callerKey}|default`;

  const bucket = `${rule.pattern}|${rule.methods?.join(",") ?? "*"}`;
  return rule.instance ? `instance|${bucket}` : `${callerKey}|${bucket}`;
}

export function rateLimitKey(ip: string, caller: ResolvedCaller = {}): string {
  if (caller.jobToken) return `job:${shortHash(caller.jobToken)}`;
  if (caller.userId) return `user:${caller.userId}`;
  return `ip:${ip || "unknown"}`;
}

interface ResolvedCaller {
  jobToken?: string | null;
  userId?: string | null;
}

function verifiedJobToken(
  token: string | undefined,
  spaceId: string | undefined,
): string | null {
  if (!token || !spaceId) return null;
  try {
    return verifyJobToken(token, spaceId) ? token : null;
  } catch {
    return null;
  }
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function blockedKeys(): ReadonlySet<string> {
  const raw = config().RATE_LIMIT_BLOCK;
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

interface CountedWindow {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly windows = new Map<string, CountedWindow>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  check(key: string, rule: RateLimitRule): RateLimitDecision {
    const now = this.now();
    const current = this.windows.get(key);

    if (!current || current.resetAt <= now) {
      this.windows.delete(key);
      this.evict(now);
      this.windows.set(key, { count: 1, resetAt: now + rule.windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, rule.max - 1),
        retryAfterSeconds: 0,
        blocked: false,
      };
    }

    if (current.count >= rule.max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / SECOND)),
        blocked: false,
      };
    }

    current.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, rule.max - current.count),
      retryAfterSeconds: 0,
      blocked: false,
    };
  }

  size(): number {
    return this.windows.size;
  }

  reset(): void {
    this.windows.clear();
  }

  private evict(now: number): void {
    if (this.windows.size < MAX_TRACKED_KEYS) return;

    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
    if (this.windows.size < MAX_TRACKED_KEYS) return;

    const target = MAX_TRACKED_KEYS - EVICTION_BATCH;
    for (const key of this.windows.keys()) {
      if (this.windows.size <= target) break;
      this.windows.delete(key);
    }
  }
}

const apiRateLimiter = new RateLimiter();

export interface RateLimitCheck extends RateLimitDecision {
  key: string;
}

interface RateLimitRequest {
  ip: string;
  jobToken?: string | undefined;
  spaceId?: string | undefined;
  userId?: string | null | undefined;
}

export const ADDRESS_WINDOW_FACTOR = 10;

function blockedCheck(key: string): RateLimitCheck {
  return {
    key,
    allowed: false,
    remaining: 0,
    retryAfterSeconds: DEFAULT_WINDOW_SECONDS,
    blocked: true,
  };
}

export function checkAddressRateLimit(
  request: RateLimitRequest,
  limiter: RateLimiter = apiRateLimiter,
): RateLimitCheck | null {
  if (!isRateLimitEnabled()) return null;

  const jobToken = verifiedJobToken(request.jobToken, request.spaceId);
  const key = rateLimitKey(request.ip, { jobToken });
  if (blockedKeys().has(key)) return blockedCheck(key);

  const rule = defaultRateLimitRule();
  const decision = limiter.check(`${key}|address`, {
    max: rule.max * AUTHENTICATED_WINDOW_FACTOR * ADDRESS_WINDOW_FACTOR,
    windowMs: rule.windowMs,
  });
  return { key, ...decision };
}

export function checkTokenRateLimit(
  request: { tokenId: string; pattern: string; method: string },
  limiter: RateLimiter = apiRateLimiter,
): RateLimitCheck | null {
  if (!isRateLimitEnabled()) return null;

  const key = rateLimitKey("", { userId: request.tokenId });
  if (blockedKeys().has(key)) return blockedCheck(key);

  const decision = limiter.check(
    windowKey(key, request.pattern, request.method, false),
    ruleForRoute(request.pattern, request.method, false, true),
  );
  return { key, ...decision };
}

export function checkRateLimit(
  request: RateLimitRequest & { pattern: string; method: string },
  limiter: RateLimiter = apiRateLimiter,
): RateLimitCheck | null {
  if (!isRateLimitEnabled()) return null;

  const jobToken = verifiedJobToken(request.jobToken, request.spaceId);
  const key = rateLimitKey(request.ip, { jobToken, userId: request.userId });

  if (blockedKeys().has(key)) return blockedCheck(key);

  const job = jobToken !== null;
  const authenticated = job || Boolean(request.userId);
  const decision = limiter.check(
    windowKey(key, request.pattern, request.method, job),
    ruleForRoute(request.pattern, request.method, job, authenticated),
  );
  return { key, ...decision };
}
