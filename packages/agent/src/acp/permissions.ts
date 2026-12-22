import { isAbsolute, relative, resolve } from "node:path";

/** What an agent on this machine may do without asking. */
export type PermissionPolicy = {
  workdir: string;
  readonly: boolean;
  autoApprove: boolean;
  allowShell: boolean;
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
const MUTATING = new Set(["edit", "delete", "move", "execute"]);

function within(workdir: string, path: string): boolean {
  const from = relative(resolve(workdir), resolve(workdir, path));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

function decide(
  policy: PermissionPolicy,
  request: PermissionRequest,
): "allow" | "reject" | "ask" {
  const call = request.toolCall ?? {};
  const kind = call.kind ?? "other";
  const paths = (call.locations ?? []).flatMap((l) => (l.path ? [l.path] : []));
  if (paths.some((path) => !within(policy.workdir, path))) return "reject";
  if (policy.readonly && MUTATING.has(kind)) return "reject";
  if (policy.autoApprove || HARMLESS.has(kind)) return "allow";
  if (kind === "execute" && policy.allowShell) return "allow";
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
