import { appOfPrincipal } from "#acl/apps.ts";
import { readJobTokenClaims } from "#acl/jobToken.ts";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";

function jobPrincipal(config: ToolConfig): string | null {
  if (!config.jobToken) return null;
  return readJobTokenClaims(config.jobToken)?.user_id ?? null;
}

export function botChannelOf(config: ToolConfig): string | null {
  const principal = jobPrincipal(config);
  return principal ? channelOfBotPrincipal(principal) : null;
}

export function managesBots(config: ToolConfig): boolean {
  const principal = jobPrincipal(config);
  if (!principal) return false;
  return channelOfBotPrincipal(principal) !== null || appOfPrincipal(principal) !== null;
}
