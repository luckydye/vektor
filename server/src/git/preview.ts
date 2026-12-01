/**
 * Previewing a repository's files as a website: HTML with its stylesheets,
 * scripts and images resolved relative to it, exactly as committed.
 *
 * The preview runs in a CSP sandbox — an opaque origin — so it cannot read
 * this origin's cookies or storage. That also means the browser sends it no
 * session, so access travels in the URL instead: a signed token naming one
 * commit of one repository, which is immutable and therefore safe to hand out
 * for as long as the token lives.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "#config";

/** How long a preview URL keeps loading its assets. */
const PREVIEW_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export interface PreviewGrant {
  spaceId: string;
  documentId: string;
  commit: string;
}

function sign(payload: string): string {
  const secret = config().AUTH_SECRET?.trim();
  // Fail closed: an empty key would make preview tokens forgeable.
  if (!secret) throw new Error("AUTH_SECRET must be configured to sign previews");
  return createHmac("sha256", secret)
    .update(`repository-preview:${payload}`)
    .digest("base64url");
}

export function createPreviewToken(grant: PreviewGrant): string {
  const payload = Buffer.from(
    JSON.stringify([
      grant.spaceId,
      grant.documentId,
      grant.commit,
      Date.now() + PREVIEW_TOKEN_TTL_MS,
    ]),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** The commit a token grants, or null when it is forged or expired. */
export function verifyPreviewToken(token: string): PreviewGrant | null {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  const [spaceId, documentId, commit, expires] = JSON.parse(
    Buffer.from(payload, "base64url").toString("utf8"),
  ) as [string, string, string, number];
  if (Date.now() > expires) return null;
  return { spaceId, documentId, commit };
}
