import { verifyJwsAccessToken } from "better-auth/oauth2";

export type Claims = Record<string, unknown>;

const REJECTED_TOKEN_CODES = new Set([
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
]);

/** Claims of a token its issuer signed for this audience; null when it is not valid. */
export async function verifyToken(
  token: string,
  expected: { issuer: string; audience: string; keysUrl: string },
): Promise<Claims | null> {
  const { issuer, audience, keysUrl } = expected;
  try {
    return await verifyJwsAccessToken(token, {
      jwksFetch: keysUrl,
      verifyOptions: { issuer, audience, requiredClaims: ["sub", "exp"] },
    });
  } catch (error) {
    // `decodeProtectedHeader` throws a plain TypeError for anything that is not a JWS/JWE,
    // such as the opaque tokens jobs use for their own callbacks.
    if (error instanceof TypeError) return null;
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && REJECTED_TOKEN_CODES.has(code)) return null;
    throw error;
  }
}
