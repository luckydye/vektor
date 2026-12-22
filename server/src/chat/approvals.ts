export type ApprovalRequest = {
  type: "approval_request";
  id: string;
  action: string;
  details: string;
  /** Epoch milliseconds. */
  expiresAt: number;
};

export type ApprovalDecision = {
  type: "approval_decision";
  id: string;
  decision: "approved" | "denied" | "timed_out" | "cancelled";
  /** The name of who decided. */
  by: string | null;
};

const APPROVAL_TIMEOUT_MS = 10 * 60_000;

const pending = new Map<
  string,
  {
    spaceId: string;
    sessionId: string;
    settle: (decision: ApprovalDecision["decision"], by: string | null) => void;
  }
>();

/** Asks in a conversation and waits; no answer in time, or a stopped turn, is not an approval. */
export function requestApproval(
  conversation: { spaceId: string; sessionId: string },
  { action, details }: { action: string; details: string },
  signal: AbortSignal | undefined,
  emit: (event: ApprovalRequest | ApprovalDecision) => void,
): Promise<ApprovalDecision> {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const settle = (decision: ApprovalDecision["decision"], by: string | null) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      const settled: ApprovalDecision = { type: "approval_decision", id, decision, by };
      emit(settled);
      resolve(settled);
    };
    const cancel = () => settle("cancelled", null);
    const timer = setTimeout(() => settle("timed_out", null), APPROVAL_TIMEOUT_MS);
    signal?.addEventListener("abort", cancel, { once: true });
    pending.set(id, { ...conversation, settle });
    const expiresAt = Date.now() + APPROVAL_TIMEOUT_MS;
    emit({ type: "approval_request", id, action, details, expiresAt });
  });
}

/** False when the request is no longer open. */
export function decideApproval(
  conversation: { spaceId: string; sessionId: string },
  id: string,
  decision: "approved" | "denied",
  by: string,
): boolean {
  const request = pending.get(id);
  if (
    request?.spaceId !== conversation.spaceId ||
    request.sessionId !== conversation.sessionId
  ) {
    return false;
  }
  request.settle(decision, by);
  return true;
}

export function describeDecision({ decision, by }: ApprovalDecision): string {
  switch (decision) {
    case "approved":
      return `Approved by ${by}. You may now perform this one action.`;
    case "denied":
      return `Denied by ${by}. Do not perform the action; ask what to do instead.`;
    case "timed_out":
      return "Nobody decided in time, so the action is not approved. Report what is blocked.";
    case "cancelled":
      return "The turn was stopped before anybody decided.";
  }
}
