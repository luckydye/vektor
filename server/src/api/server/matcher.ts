import type { ApiRouteModule } from "./types.ts";

export interface CompiledRoute {
  regex: RegExp;
  paramNames: string[];
  hasCatchAll: boolean;
  specificity: number[];
  module: ApiRouteModule;
  pattern: string;
}

const SEGMENT_LITERAL = 2;
const SEGMENT_PARAM = 1;
const SEGMENT_REST = 0;

export function compileRoute(pattern: string, module: ApiRouteModule): CompiledRoute {
  const segments = pattern.split("/").filter((s) => s.length > 0);
  const paramNames: string[] = [];
  const specificity: number[] = [];
  let hasCatchAll = false;
  let regexBody = "";

  for (const segment of segments) {
    const restMatch = segment.match(/^\[\.\.\.(.+)\]$/);
    if (restMatch) {
      paramNames.push(restMatch[1]);
      hasCatchAll = true;
      specificity.push(SEGMENT_REST);
      regexBody += "/(.+)";
      continue;
    }

    const paramMatch = segment.match(/^\[(.+)\]$/);
    if (paramMatch) {
      paramNames.push(paramMatch[1]);
      specificity.push(SEGMENT_PARAM);
      regexBody += "/([^/]+)";
      continue;
    }

    specificity.push(SEGMENT_LITERAL);
    regexBody += `/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
  }

  const regex = new RegExp(`^${regexBody || "/"}/?$`);
  return { regex, paramNames, hasCatchAll, specificity, module, pattern };
}

export function sortRoutes(routes: CompiledRoute[]): CompiledRoute[] {
  return [...routes].sort((a, b) => {
    const len = Math.max(a.specificity.length, b.specificity.length);
    for (let i = 0; i < len; i++) {
      const sa = a.specificity[i] ?? -1;
      const sb = b.specificity[i] ?? -1;
      if (sa !== sb) return sb - sa;
    }
    return 0;
  });
}

export interface RouteMatch {
  module: ApiRouteModule;
  params: Record<string, string | undefined>;
  pattern: string;
}

function isSafeParamValue(value: string, isCatchAll: boolean): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point of this check
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.includes("\\")) return false;
  if (isCatchAll) {
    return value.split("/").every((segment) => segment !== ".." && segment !== ".");
  }
  return !value.includes("/") && value !== ".." && value !== ".";
}

export function matchRoute(routes: CompiledRoute[], pathname: string): RouteMatch | null {
  for (const route of routes) {
    const match = route.regex.exec(pathname);
    if (!match) continue;

    const params: Record<string, string | undefined> = {};
    let valid = true;
    route.paramNames.forEach((name, index) => {
      const raw = match[index + 1];
      let value: string | undefined;
      try {
        value = raw === undefined ? undefined : decodeURIComponent(raw);
      } catch {
        value = raw;
      }
      const isCatchAll = route.hasCatchAll && index === route.paramNames.length - 1;
      if (value !== undefined && !isSafeParamValue(value, isCatchAll)) {
        valid = false;
        return;
      }
      params[name] = value;
    });
    if (!valid) return null;

    return { module: route.module, params, pattern: route.pattern };
  }

  return null;
}
