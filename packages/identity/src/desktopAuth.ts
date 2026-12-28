import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { constantTimeEqual, generateRandomString } from "better-auth/crypto";

export const HANDOFF_TTL_MS = 2 * 60 * 1000;
export const HEX_64 = /^[0-9a-f]{64}$/;
export const CODE = /^[A-Za-z0-9]{32}$/;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function handoffCode(): string {
  return generateRandomString(32, "a-z", "A-Z", "0-9");
}

export function handoffIdentifier(code: string): string {
  return `desktop-handoff:${code}`;
}

/** The link that hands `code` to the app on this device. */
export function handoffLink(code: string): string {
  return `vektor-desktop://auth?code=${encodeURIComponent(code)}`;
}

export const desktopAuth = () =>
  ({
    id: "desktop-auth",
    endpoints: {
      startDesktopHandoff: createAuthEndpoint(
        "/desktop-handoff/start",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const challenge = (ctx.body as { challenge?: unknown } | undefined)?.challenge;
          if (typeof challenge !== "string" || !HEX_64.test(challenge)) {
            throw new APIError("BAD_REQUEST", { message: "Invalid challenge" });
          }
          const code = handoffCode();
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: handoffIdentifier(code),
            value: JSON.stringify({ userId: ctx.context.session.user.id, challenge }),
            expiresAt: new Date(Date.now() + HANDOFF_TTL_MS),
          });
          return ctx.json({ url: handoffLink(code) });
        },
      ),

      completeDesktopHandoff: createAuthEndpoint(
        "/desktop-handoff/complete",
        { method: "GET" },
        async (ctx) => {
          const { code, verifier } = (ctx.query ?? {}) as Record<string, unknown>;
          if (
            typeof code !== "string" ||
            !CODE.test(code) ||
            typeof verifier !== "string" ||
            !HEX_64.test(verifier)
          ) {
            throw new APIError("BAD_REQUEST", { message: "Invalid sign-in link" });
          }
          const stored = await ctx.context.internalAdapter.consumeVerificationValue(
            handoffIdentifier(code),
          );
          if (!stored || stored.expiresAt < new Date()) {
            throw new APIError("UNAUTHORIZED", { message: "Sign-in link expired" });
          }
          const { userId, challenge } = JSON.parse(stored.value) as {
            userId: string;
            challenge: string;
          };
          if (!constantTimeEqual(await sha256Hex(verifier), challenge)) {
            throw new APIError("UNAUTHORIZED", { message: "Invalid sign-in link" });
          }
          const user = await ctx.context.internalAdapter.findUserById(userId);
          if (!user) {
            throw new APIError("UNAUTHORIZED", { message: "User not found" });
          }
          const session = await ctx.context.internalAdapter.createSession(userId);
          await setSessionCookie(ctx, { session, user });
          throw ctx.redirect("/");
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
