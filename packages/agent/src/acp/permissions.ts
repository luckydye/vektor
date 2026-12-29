import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** What an agent on this machine may do without asking. */
export type PermissionPolicy = {
  workdir: string;
  readonly: boolean;
  autoApprove: boolean;
  allowShell: boolean;
  /** Auto-approve pathless non-shell tools (such as MCP tools). */
  allowMcp?: boolean;
  /** Only allow MCP tools; reject local filesystem and shell tool requests. */
  mcpOnly?: boolean;
  /** Auto-approve all permission requests without path or tool restrictions. */
  bypassPermissions?: boolean;
  /** Configured MCP server names, used to recognize MCP tools sent with kind `"execute"`. */
  mcpServers?: readonly string[];
  confirm(question: string): Promise<boolean>;
};

type PermissionRequest = {
  toolCall?: {
    title?: string;
    kind?: string;
    locations?: Array<{ path?: string }>;
    rawInput?: unknown;
  };
  options?: Array<{ optionId: string; kind: string }>;
};

const HARMLESS = new Set(["read", "search", "think"]);

function canonicalPath(target: string): string {
  const abs = resolve(target);
  const missing: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length > 0 ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      missing.push(relative(parent, current));
      current = parent;
    }
  }
}

function within(workdir: string, path: string): boolean {
  const root = canonicalPath(workdir);
  const target = canonicalPath(resolve(workdir, path));
  const from = relative(root, target);
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

function isMcpTitle(title: string | undefined, mcpServers?: readonly string[]): boolean {
  const trimmed = title?.trim() ?? "";
  if (!trimmed) return false;
  if (/^mcp(?:\s+tool\b|__|:|\/)/i.test(trimmed)) return true;
  if (mcpServers?.length) {
    for (const server of mcpServers) {
      if (
        trimmed.startsWith(`${server}/`) ||
        trimmed.startsWith(`${server}:`) ||
        trimmed.startsWith(`${server}__`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function decide(
  policy: PermissionPolicy,
  request: PermissionRequest,
): "allow" | "reject" | "ask" {
  if (policy.bypassPermissions) return "allow";
  const call = request.toolCall ?? {};
  const kind = call.kind ?? "other";
  const paths = (call.locations ?? []).flatMap((l) => (l.path ? [l.path] : []));
  if (policy.mcpOnly) {
    if (paths.length > 0) return "reject";
    if (kind === "execute") {
      return isMcpTitle(call.title, policy.mcpServers) ? "allow" : "reject";
    }
    return "allow";
  }
  if (paths.some((path) => !within(policy.workdir, path))) return "reject";
  if (policy.readonly && !HARMLESS.has(kind)) return "reject";
  if (HARMLESS.has(kind)) return "allow";
  if (kind === "execute" && policy.allowShell) return "allow";
  if (
    kind === "execute" &&
    policy.allowMcp &&
    paths.length === 0 &&
    isMcpTitle(call.title, policy.mcpServers)
  ) {
    return "allow";
  }
  if (kind === "execute") return "ask";
  if (paths.length === 0) return policy.allowMcp ? "allow" : "ask";
  if (policy.autoApprove) return "allow";
  return "ask";
}

export async function answerPermission(
  policy: PermissionPolicy,
  params: unknown,
): Promise<{
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}> {
  const request = (params ?? {}) as PermissionRequest;
  let decision = decide(policy, request);
  if (decision === "ask") {
    const call = request.toolCall ?? {};
    const question = `Allow ${call.title ?? call.kind ?? "this action"}?`;
    decision = (await policy.confirm(question)) ? "allow" : "reject";
  }
  const wanted =
    decision === "allow"
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
  const option = wanted
    .map((kind) => request.options?.find((o) => o.kind === kind))
    .find((o) => o !== undefined);
  return option
    ? { outcome: { outcome: "selected", optionId: option.optionId } }
    : { outcome: { outcome: "cancelled" } };
}
