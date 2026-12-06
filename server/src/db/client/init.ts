import { sql } from "drizzle-orm";
import * as authSchema from "#db/schema/auth.ts";
import type { Platform } from "#platform/platform.ts";
import type { Database } from "./connection.ts";
import { exec } from "./query.ts";
import {
  addColumnIfMissing,
  generateCreateTableSQL,
  renameColumnIfNeeded,
} from "./schemaUtils.ts";

export async function prepareAuthDb(authDb: Database) {
  const userSQL = generateCreateTableSQL(authSchema.user);
  const sessionSQL = generateCreateTableSQL(authSchema.session);
  const accountSQL = generateCreateTableSQL(authSchema.account);
  const verificationSQL = generateCreateTableSQL(authSchema.verification);
  const spaceIndexSQL = generateCreateTableSQL(authSchema.spaceIndex);

  await exec(authDb, sql.raw(userSQL));
  await exec(authDb, sql.raw(sessionSQL));
  await exec(authDb, sql.raw(accountSQL));
  await exec(authDb, sql.raw(verificationSQL));
  await exec(authDb, sql.raw(spaceIndexSQL));
  for (const table of [
    authSchema.jwks,
    authSchema.oauthClient,
    authSchema.oauthRefreshToken,
    authSchema.oauthAccessToken,
    authSchema.oauthConsent,
  ]) {
    await exec(authDb, sql.raw(generateCreateTableSQL(table)));
  }
  await renameColumnIfNeeded(authDb, authSchema.spaceIndex.location, "database_url");
  await addColumnIfMissing(authDb, authSchema.spaceIndex.authTokenCiphertext);
  await addColumnIfMissing(authDb, authSchema.spaceIndex.authTokenIv);
  await addColumnIfMissing(authDb, authSchema.spaceIndex.authTokenAuthTag);
  await addColumnIfMissing(authDb, authSchema.spaceIndex.deletedAt);
  await exec(
    authDb,
    sql.raw(
      "CREATE UNIQUE INDEX IF NOT EXISTS space_index_active_slug_unique ON space_index (slug) WHERE status = 'active'",
    ),
  );
  // Lookups bind the status as a parameter, which the partial index above can't serve.
  await exec(
    authDb,
    sql.raw("CREATE INDEX IF NOT EXISTS space_index_slug ON space_index (slug)"),
  );
}
