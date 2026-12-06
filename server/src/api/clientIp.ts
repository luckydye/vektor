import { isTrustProxyEnabled } from "#config";

export function resolveClientIp(
  socketIp: string | null | undefined,
  forwardedFor: string | null | undefined,
): string {
  const socket = socketIp ?? "";
  if (!isTrustProxyEnabled()) return socket;
  return forwardedFor?.split(",").at(-1)?.trim() || socket;
}
