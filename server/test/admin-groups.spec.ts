import { user } from "@vektorapp/identity/schema";
import { inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { canCreateSpace, isInstanceAdmin, userAdminGroups } from "#acl/identity.ts";
import { adminGroups } from "#acl/instanceGroups.ts";
import { LOCAL_USER_ID } from "#config";
import { spaceIndex } from "#db/schema/spaceIndex.ts";
import { services } from "./helpers/services.ts";

function setAdmins(value: string | undefined) {
  if (value === undefined) {
    delete process.env.VEKTOR_ADMIN_GROUPS;
    return;
  }
  process.env.VEKTOR_ADMIN_GROUPS = value;
}

const writtenUsers: string[] = [];
const writtenSpaceRecords: string[] = [];

afterEach(async () => {
  setAdmins(undefined);
  delete process.env.VEKTOR_SPACE_CREATION_GROUPS;
  delete process.env.VEKTOR_NO_AUTH;
  delete process.env.VEKTOR_MAX_SPACES_PER_USER;

  if (writtenSpaceRecords.length > 0) {
    await services.authDb
      .delete(spaceIndex)
      .where(inArray(spaceIndex.id, writtenSpaceRecords.splice(0)));
  }
  if (writtenUsers.length > 0) {
    await services.authDb
      .delete(user)
      .where(inArray(user.id, writtenUsers.splice(0)));
  }
});

async function createUserInGroups(groups: string[]): Promise<string> {
  const id = `user_${crypto.randomUUID()}`;
  const now = new Date();
  await services.authDb
    .insert(user)
    .values({
      id,
      name: id,
      email: `${id}@example.com`,
      groups: JSON.stringify(groups),
      createdAt: now,
      updatedAt: now,
    });
  writtenUsers.push(id);
  return id;
}

async function recordSpaceCreatedBy(createdBy: string): Promise<void> {
  const spaceId = `space_${crypto.randomUUID()}`;
  const recordId = `database_${crypto.randomUUID()}`;
  const now = new Date();
  await services.authDb
    .insert(spaceIndex)
    .values({
      id: recordId,
      location: `memory:${spaceId}`,
      status: "active",
      spaceId,
      name: spaceId,
      slug: spaceId,
      createdBy,
      createdAt: now,
      updatedAt: now,
    });
  writtenSpaceRecords.push(recordId);
}

describe("adminGroups", () => {
  it("names nobody when unset or blank", () => {
    setAdmins(undefined);
    expect(adminGroups()).toEqual([]);

    setAdmins("   ");
    expect(adminGroups()).toEqual([]);
  });

  it("parses a comma-separated list, trimming each entry", () => {
    setAdmins("vektor-admins, platform.team ,eng:leads");
    expect(adminGroups()).toEqual(["vektor-admins", "platform.team", "eng:leads"]);
  });

  it("drops entries that are not well-formed group names", () => {
    setAdmins(`good-group,bad group,also"bad,${"x".repeat(65)},fine_1`);
    expect(adminGroups()).toEqual(["good-group", "fine_1"]);
  });

  it("never honours the synthetic public group", () => {
    setAdmins("public");
    expect(adminGroups()).toEqual([]);

    setAdmins("public,vektor-admins");
    expect(adminGroups()).toEqual(["vektor-admins"]);
  });
});

describe("isInstanceAdmin", () => {
  it("is nobody while no group is configured", async () => {
    setAdmins(undefined);
    await expect(isInstanceAdmin(services.identity, "user-1")).resolves.toBe(false);
  });

  it("refuses an absent or public principal", async () => {
    setAdmins("vektor-admins");
    await expect(isInstanceAdmin(services.identity, null)).resolves.toBe(false);
    await expect(isInstanceAdmin(services.identity, "")).resolves.toBe(false);
  });

  it("never admits an access token principal", async () => {
    setAdmins("vektor-admins");
    await expect(isInstanceAdmin(services.identity, `token_${crypto.randomUUID()}`)).resolves.toBe(false);
  });

  it("admits the local user in no-auth mode", async () => {
    process.env.VEKTOR_NO_AUTH = "1";
    setAdmins("vektor-admins");
    await expect(isInstanceAdmin(services.identity, LOCAL_USER_ID)).resolves.toBe(true);
  });

  it("admits the local user with no admin group configured", async () => {
    process.env.VEKTOR_NO_AUTH = "1";
    setAdmins(undefined);
    await expect(isInstanceAdmin(services.identity, LOCAL_USER_ID)).resolves.toBe(true);
  });

  it("does not admit the local user id while auth is on", async () => {
    setAdmins("vektor-admins");
    await expect(isInstanceAdmin(services.identity, LOCAL_USER_ID)).resolves.toBe(false);
  });
});

describe("userAdminGroups", () => {
  it("is empty while no group is configured", async () => {
    setAdmins(undefined);
    await expect(userAdminGroups(services.identity, "user-1")).resolves.toEqual([]);
  });

  it("names only the configured groups the user is in", async () => {
    setAdmins("vektor-admins,platform-team");
    await expect(userAdminGroups(services.identity, "user-1")).resolves.toEqual([]);
  });
});

describe("canCreateSpace with an admin group", () => {
  it("keeps the local no-auth admin creating despite an allow list", async () => {
    process.env.VEKTOR_NO_AUTH = "1";
    process.env.VEKTOR_SPACE_CREATION_GROUPS = "space-admins";
    setAdmins("vektor-admins");
    await expect(canCreateSpace(services, LOCAL_USER_ID)).resolves.toBe(true);
  });

  it("lets an admin past the per-user space cap", async () => {
    setAdmins("vektor-admins");
    process.env.VEKTOR_MAX_SPACES_PER_USER = "1";

    const admin = await createUserInGroups(["vektor-admins"]);
    const member = await createUserInGroups([]);
    await recordSpaceCreatedBy(admin);
    await recordSpaceCreatedBy(member);

    await expect(canCreateSpace(services, admin)).resolves.toBe(true);
    await expect(canCreateSpace(services, member)).resolves.toBe(false);
  });

  it("still denies a non-admin outside the allow list", async () => {
    process.env.VEKTOR_SPACE_CREATION_GROUPS = "public";
    setAdmins("vektor-admins");
    await expect(canCreateSpace(services, "user-1")).resolves.toBe(false);
  });
});
