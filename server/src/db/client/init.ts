import * as authSchema from "@vektorapp/identity/schema";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { cliLogin } from "#db/schema/cliLogin.ts";
import { quotaPolicy } from "#db/schema/quota.ts";
import { spaceGuest, spaceInvitation, spaceRole } from "#db/schema/spaceAccess.ts";
import { spaceIndex } from "#db/schema/spaceIndex.ts";
import { userAvatar } from "#db/schema/userAvatar.ts";
import type { Database } from "./connection.ts";
import { exec } from "./query.ts";
import {
  addColumnIfMissing,
  generateCreateTableSQL,
  renameColumnIfNeeded,
} from "./schemaUtils.ts";

async function prepareIdentityTables(authDb: Database) {
  for (const table of [
    authSchema.user,
    authSchema.session,
    authSchema.account,
    authSchema.verification,
    authSchema.jwks,
    authSchema.oauthClient,
    authSchema.oauthRefreshToken,
    authSchema.oauthAccessToken,
    authSchema.oauthConsent,
  ]) {
    await exec(authDb, sql.raw(generateCreateTableSQL(table)));
  }
}

async function prepareSpaceIndex(authDb: Database) {
  await exec(authDb, sql.raw(generateCreateTableSQL(spaceIndex)));
  await renameColumnIfNeeded(authDb, spaceIndex.location, "database_url");
  await addColumnIfMissing(authDb, spaceIndex.authTokenCiphertext);
  await addColumnIfMissing(authDb, spaceIndex.authTokenIv);
  await addColumnIfMissing(authDb, spaceIndex.authTokenAuthTag);
  await addColumnIfMissing(authDb, spaceIndex.deletedAt);
  await addColumnIfMissing(authDb, spaceIndex.preferences);
  await exec(
    authDb,
    sql.raw(
      "CREATE UNIQUE INDEX IF NOT EXISTS space_index_active_slug_unique ON space_index (slug) WHERE status = 'active'",
    ),
  );
  await exec(
    authDb,
    sql.raw("CREATE INDEX IF NOT EXISTS space_index_slug ON space_index (slug)"),
  );
}

async function prepareQuotaPolicy(authDb: Database) {
  await exec(authDb, sql.raw(generateCreateTableSQL(quotaPolicy)));
  await exec(
    authDb,
    sql.raw(
      "CREATE UNIQUE INDEX IF NOT EXISTS quota_policy_subject ON quota_policy (scope, subject_id, quota_key)",
    ),
  );
}

async function prepareSpaceAccess(authDb: Database) {
  await exec(authDb, sql.raw(generateCreateTableSQL(spaceInvitation)));
  for (const table of [spaceRole, spaceGuest]) {
    await exec(authDb, sql.raw(generateCreateTableSQL(table)));
    const { name } = getTableConfig(table);
    await exec(
      authDb,
      sql.raw(
        `CREATE INDEX IF NOT EXISTS ${name}_grantee ON ${name} (grantee_type, grantee_id)`,
      ),
    );
  }
}

/** On Cloudflare, `services/cloudflare/migrations` does this: a change here needs a new file there. */
export async function prepareAuthDb(authDb: Database) {
  await prepareIdentityTables(authDb);
  await prepareSpaceIndex(authDb);
  await prepareSpaceAccess(authDb);
  await prepareQuotaPolicy(authDb);
  await exec(authDb, sql.raw(generateCreateTableSQL(cliLogin)));
  await exec(authDb, sql.raw(generateCreateTableSQL(userAvatar)));
}
