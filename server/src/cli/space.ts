import type { Database } from "@vektorapp/identity";
import { Permission } from "#acl/permissions.ts";
import { grantSpaceRole } from "#acl/spaceRoles.ts";
import { corePlatform } from "#core/client.ts";
import { listActiveSpaceIds, listSpaceDatabaseRecords } from "#db/spaceIndex.ts";
import {
  attachExistingSpaceDatabase,
  enableSpaceDatabase,
  registerAvailableSpaceDatabase,
  setSpaceDatabaseAuthToken,
} from "#services/bun/spaceDatabase.ts";
import type { AccessServices, Services } from "#services/services.ts";
import { adoptSpace, purgeExpiredSpaces, purgeSpace } from "#spaces/spaces.ts";

export async function commandSpaceRegister(
  authDb: Database,
  databaseUrl: string,
  authToken?: string,
): Promise<void> {
  const database = await registerAvailableSpaceDatabase(authDb, databaseUrl, authToken);
  process.stdout.write(`${database.id}\t${database.status}\t${database.location}\n`);
}

export async function commandSpaceList(authDb: Database): Promise<void> {
  const databases = await listSpaceDatabaseRecords(authDb);
  for (const database of databases) {
    process.stdout.write(
      `${database.id}\t${database.status}\t${database.spaceId ?? "-"}\t${database.location}\n`,
    );
  }
}

export async function commandSpaceAttach(
  services: AccessServices,
  databaseUrl: string,
  ownerEmail: string,
  authToken?: string,
): Promise<void> {
  const [userId] = await services.identity.users.idsByEmail([ownerEmail]);
  if (!userId) throw new Error(`No user found with email "${ownerEmail}"`);

  const space = await attachExistingSpaceDatabase(
    services.authDb,
    databaseUrl,
    authToken,
  );
  await adoptSpace(services, space.spaceId);
  await grantSpaceRole(services.authDb, space.spaceId, { userId }, Permission.OWNER, {});
  process.stdout.write(`${space.spaceId}\t${space.slug}\t${space.name}\n`);
}

export async function commandSpaceEnable(
  services: AccessServices,
  databaseId: string,
): Promise<void> {
  const database = await enableSpaceDatabase(services.authDb, databaseId);
  if (database.status === "active" && database.spaceId) {
    await adoptSpace(services, database.spaceId);
  }
  process.stdout.write(`${database.id}\t${database.status}\t${database.location}\n`);
}

export async function commandSpaceToken(
  authDb: Database,
  databaseId: string,
  authToken: string,
): Promise<void> {
  await setSpaceDatabaseAuthToken(authDb, databaseId, authToken);
  process.stdout.write(`${databaseId}\tok\n`);
}

export async function commandSpacePurge(
  services: Pick<Services, "authDb" | "spaceDatabase">,
  spaceId?: string,
): Promise<void> {
  if (spaceId) {
    await purgeSpace(services, spaceId);
    process.stdout.write(`${spaceId}\tpurged\n`);
    return;
  }
  const purged = await purgeExpiredSpaces(services);
  for (const id of purged) process.stdout.write(`${id}\tpurged\n`);
  process.stdout.write(`${purged.length} space(s) purged\n`);
}

export async function commandSpaceMigrate(
  authDb: Database,
  spaceId?: string,
): Promise<void> {
  const spaceIds = spaceId ? [spaceId] : await listActiveSpaceIds(authDb);
  const core = await corePlatform();

  let failed = 0;
  for (const id of spaceIds) {
    try {
      const space = await (await core.space(id)).read();
      if (!space) throw new Error("space metadata is missing");
      process.stdout.write(`${id}\tcurrent\t-\n`);
      core.closeSpace(id);
    } catch (error) {
      failed++;
      process.stdout.write(`${id}\terror\t${(error as Error).message}\n`);
    }
  }

  if (failed > 0) {
    throw new Error(`${failed} of ${spaceIds.length} space databases failed to migrate`);
  }
}
