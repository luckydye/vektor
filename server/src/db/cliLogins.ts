import { randomBytes } from "node:crypto";
import { eq, lt } from "drizzle-orm";
import type { Database } from "#db/client/connection.ts";
import { one } from "#db/client/query.ts";
import { cliLogin } from "#db/schema/cliLogin.ts";

type CliLogin = typeof cliLogin.$inferSelect;

/** Keeps a step of a CLI login and returns the secret that continues it. */
export async function createCliLogin(
  authDb: Database,
  login: Pick<CliLogin, "userId" | "redirectUri" | "state" | "spaceId">,
  ttlMs: number,
): Promise<string> {
  const now = Date.now();
  await authDb.delete(cliLogin).where(lt(cliLogin.expiresAt, new Date(now)));
  const id = randomBytes(32).toString("hex");
  await authDb
    .insert(cliLogin)
    .values({ ...login, id, expiresAt: new Date(now + ttlMs) });
  return id;
}

/** Works once per secret; null when it is unknown, used or expired. */
export async function takeCliLogin(
  authDb: Database,
  id: string,
): Promise<CliLogin | null> {
  const login = await one(
    authDb.delete(cliLogin).where(eq(cliLogin.id, id)).returning(),
  );
  return login && login.expiresAt.getTime() > Date.now() ? login : null;
}
